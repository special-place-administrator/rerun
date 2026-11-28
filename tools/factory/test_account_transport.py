import io
import unittest
import urllib.request
from email.message import Message
from unittest.mock import patch
from urllib.response import addinfourl

import dispatch as D


class Response(addinfourl):
    msg = 'synthetic response'


class AccountTransport(unittest.TestCase):
    url = 'https://account.invalid/mcp'

    def invoke(self, code, headers, body):
        def reply(handler, req):
            self.assertEqual(req.full_url, self.url, 'unexpected follow-up request')
            return Response(io.BytesIO(body), headers, req.full_url, code)

        with patch.object(urllib.request.HTTPSHandler, 'https_open', reply):
            return D.make_account(self.url, 'synthetic')('get_run', {})

    def test_account_refuses_redirects(self):
        headers = Message()
        headers['Location'] = 'https://other.invalid/mcp'
        with self.assertRaisesRegex(D.Error, 'HTTP 302'):
            self.invoke(302, headers, b'')

    def test_account_accepts_direct_response(self):
        reply = b'{"result":{"content":[{"type":"text","text":"{\\"id\\":\\"run-1\\"}"}]}}'
        self.assertEqual(self.invoke(200, Message(), reply), {'id': 'run-1'})
