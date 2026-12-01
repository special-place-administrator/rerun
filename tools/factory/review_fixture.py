import json
import os
from unittest.mock import patch


IDS = {'LINUS': 102, 'BRUCE': 103, 'CODE': 104, 'MARGARET': 105, 'HOPPER': 106}


def assignments():
    return patch.dict(os.environ, FACTORY_REVIEWER_IDS=json.dumps(IDS))


def author(role, timestamp):
    return dict(user={'id': IDS[role], 'type': 'User', 'login': 'fixture-' + role.lower()},
                created_at=timestamp, updated_at=timestamp)


def comment(role, sha, i=0):
    stamp = '2026-11-12T10:%02d:00Z' % i
    return dict(author(role, stamp), id=i + 1, html_url='u/%d' % i,
                body='Review ACCEPT @%s: %s ACCEPT @%s: ok' % (sha, role, sha))
