import io
import json
import os
import ghclient
import unittest
import urllib.request
from email.message import Message
from unittest.mock import patch
from urllib.response import addinfourl

import dispatch as D
import engine


class Response(addinfourl):
    msg = 'synthetic response'


class AccountTransport(unittest.TestCase):
    url = 'https://account.invalid/mcp'

    def invoke(self, code, headers, body):
        def reply(handler, req):
            self.assertEqual(req.full_url, self.url, 'unexpected follow-up request')
            if code == 200:
                body_bytes = json.dumps(dict(json.loads(body), jsonrpc='2.0', id=json.loads(req.data)['id'])).encode()
            else:
                body_bytes = body
            return Response(io.BytesIO(body_bytes), headers, req.full_url, code)

        with patch.object(urllib.request.HTTPSHandler, 'https_open', reply):
            return D.make_account(self.url, 'synthetic')('get_run', {})

    def test_account_refuses_redirects(self):
        headers = Message()
        headers['Location'] = 'https://other.invalid/mcp'
        with self.assertRaisesRegex(D.Error, 'HTTP 302'):
            self.invoke(302, headers, b'')

    def test_engine_receipts_only_use_the_first_response(self):
        path = 'https://engine.invalid/agents/a/sessions/s/messages'
        for code in (200, 301, 302, 303, 307, 308):
            seen = []
            def reply(handler, req):
                seen.append(req.full_url)
                self.assertEqual(req.full_url, path)
                self.assertEqual(req.get_header('Authorization'), 'Bearer fixture')
                headers = Message()
                if code != 200:
                    headers['Location'] = 'https://unreachable.invalid/'
                return Response(io.BytesIO(b'{"messages":["direct"]}'), headers, path, code)
            with self.subTest(code=code), patch.object(urllib.request.HTTPSHandler, 'https_open', reply):
                client = engine.Engine('https://engine.invalid', 'fixture')
                if code == 200:
                    self.assertEqual(client.session_messages('a', 's'), ['direct'])
                else:
                    with self.assertRaisesRegex(engine.EngineError, 'HTTP %d' % code):
                        client.session_messages('a', 's')
                self.assertEqual(seen, [path])

    def test_repository_evidence_requires_the_original_response(self):
        url = 'https://api.invalid/repos/o/r/git/ref/heads/job'
        client = ghclient.Client('https://api.invalid', 'o/r', 'FIXTURE_GH')
        for location in (None, 'https://other.invalid/x', 'https://api.invalid/repos/o/moved/ref'):
            calls = []
            def reply(handler, req):
                calls.append(req.full_url)
                headers = Message()
                if location and len(calls) == 1:
                    headers['Location'] = location
                    return Response(io.BytesIO(), headers, url, 301)
                return Response(io.BytesIO(b'{"ref":"original"}'), headers, req.full_url, 200)
            with self.subTest(location=location), patch.dict(os.environ, FIXTURE_GH='fixture'), patch.object(urllib.request.HTTPSHandler, 'https_open', reply):
                if location:
                    with self.assertRaises(ghclient.GhError):
                        client.get('/git/ref/heads/job')
                else:
                    self.assertEqual(client.get('/git/ref/heads/job'), {'ref': 'original'})
                self.assertEqual(calls, [url])

    def test_refusals_and_success_require_one_correlated_message(self):
        for wire in ('json', 'sse'):
            for outcome in ('ack', 'refuse'):
                for variant in ('match', 'foreign', 'version', 'event'):
                    if variant == 'event' and wire == 'json':
                        continue
                    def reply(req, timeout):
                        sent = json.loads(req.data)
                        payload = {'code': 'invalid_goal'} if outcome == 'refuse' else {'runId': 'one'}
                        result: dict = {'content': [{'type':'text', 'text':json.dumps(payload)}]}
                        if outcome == 'refuse':
                            result['isError'] = True
                        else:
                            result['structuredContent'] = payload
                        msg = dict(jsonrpc='1.0' if variant == 'version' else '2.0',
                                   id='unrelated' if variant == 'foreign' else sent['id'], result=result)
                        text = json.dumps(msg)
                        if wire == 'sse':
                            text = 'event: %s\ndata: %s\n\n' % ('notice' if variant == 'event' else 'message', text)
                        return io.BytesIO(text.encode())
                    call = D.make_account(self.url, 'fixture', reply)
                    with self.subTest(wire=wire, outcome=outcome, variant=variant):
                        if variant != 'match':
                            with self.assertRaises(D.Error) as error:
                                call('send_message', {})
                            self.assertNotIsInstance(error.exception, D.stops.Refused)
                        elif outcome == 'refuse':
                            with self.assertRaises(D.InvalidGoal):
                                call('send_message', {})
                        else:
                            self.assertEqual(call('send_message', {}), {'runId': 'one'})

    def test_duplicate_correlation_fields_are_unknown(self):
        def reply(req, timeout):
            result = json.dumps({'content': [{'type': 'text', 'text': '{"runId":"one"}'}]})
            request_id = json.dumps(json.loads(req.data)['id'])
            body = '{"jsonrpc":"2.0","id":"other","id":%s,"result":%s}' % (request_id, result)
            return io.BytesIO(body.encode())
        with self.assertRaises(D.Error) as error:
            D.make_account(self.url, 'fixture', reply)('send_message', {})
        self.assertNotIsInstance(error.exception, D.stops.Refused)

    def test_account_accepts_direct_response(self):
        reply = b'{"result":{"content":[{"type":"text","text":"{\\"id\\":\\"run-1\\"}"}]}}'
        self.assertEqual(self.invoke(200, Message(), reply), {'id': 'run-1'})
