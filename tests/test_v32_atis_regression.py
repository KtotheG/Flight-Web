"""v32: ATIS Relay JSON is normalized to readable D-ATIS text; empty {} -> 204 (no D-ATIS)."""
import json
import os
import sys
import time
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import server  # noqa: E402


def rpc(text):
    return json.dumps({"jsonrpc": "2.0", "id": 1, "result": {"content": [{"type": "text", "text": text}]}}).encode()


class V32Atis(unittest.TestCase):
    def norm(self, text):
        return server._atis_payload(200, "application/json", rpc(text))

    def test_single_object(self):
        stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() - 300))
        status, ctype, body = self.norm(json.dumps({"airport_id": "KPHX", "atis_code": "I", "text": "-  PHX ATIS INFO I 2351Z. TEST",
                                                    "display_type": "atis", "observed_at": stamp}))
        self.assertEqual(status, 200)
        self.assertEqual(body.decode(), "ATIS-OBSERVED %s\nPHX ATIS INFO I 2351Z. TEST" % stamp)
        self.assertNotIn(b"airport_id", body)

    def test_arrival_departure_object_and_array(self):
        doc = {"arrival": {"text": "-  DFW ARR INFO W 2353Z.", "display_type": "arrival", "letter": "W", "observed_at": "2026-12-21T00:42:01Z"},
               "departure": {"text": "-  DFW DEP INFO X 2353Z.", "display_type": "departure", "letter": "X", "observed_at": "2026-12-21T00:42:03Z"}}
        body = self.norm(json.dumps(doc))[2].decode()
        self.assertEqual(body, "ATIS-OBSERVED 2026-12-21T00:42:03Z\nARRIVAL ATIS\nDFW ARR INFO W 2353Z.\n\nDEPARTURE ATIS\nDFW DEP INFO X 2353Z.")
        body = self.norm(json.dumps([{"text": "-  LAX ATIS INFO H 2353Z.", "observed_at": "2026-12-21T00:42:06+00:00"}]))[2].decode()
        self.assertEqual(body, "ATIS-OBSERVED 2026-12-21T00:42:06+00:00\nLAX ATIS INFO H 2353Z.")

    def test_empty_payloads_mean_no_datis(self):
        for empty in ("{}", "[]", '{"airport_id":"KTUS"}', "  "):
            if not empty.strip():
                continue
            self.assertEqual(self.norm(empty)[0], 204, empty)

    def test_plain_text_passthrough(self):
        self.assertEqual(self.norm("AIRPORT INFORMATION ALPHA")[2], b"AIRPORT INFORMATION ALPHA")

    def test_bad_observed_at_ignored(self):
        body = self.norm(json.dumps({"text": "PHX ATIS INFO I 2351Z", "observed_at": "<script>"}))[2].decode()
        self.assertEqual(body, "PHX ATIS INFO I 2351Z")


if __name__ == "__main__":
    unittest.main()
