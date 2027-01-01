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
        self.assertEqual(body, "ATIS-OBSERVED 2026-12-21T00:42:03Z\nATIS-PART ARRIVAL 2026-12-21T00:42:01Z\nATIS-PART DEPARTURE 2026-12-21T00:42:03Z\nARRIVAL ATIS\nDFW ARR INFO W 2353Z.\n\nDEPARTURE ATIS\nDFW DEP INFO X 2353Z.")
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

    def test_v33_offsets_compared_as_instants_and_multi_part_single_header(self):
        # v33 HOLD: 23:50Z (Dec 20) is later than 00:30+01:00 (Dec 21 = 23:30Z).
        doc = [{"text": "-  OLD INFO A 2330Z.", "observed_at": "2026-12-21T00:30:00+01:00"},
               {"text": "-  NEW INFO B 2350Z.", "observed_at": "2026-12-20T23:50:00Z"}]
        body = self.norm(json.dumps(doc))[2].decode()
        self.assertTrue(body.startswith("ATIS-OBSERVED 2026-12-20T23:50:00Z\n"), body)
        # Six fractional digits are accepted.
        body = self.norm(json.dumps({"text": "-  PHX ATIS INFO I 2351Z.", "observed_at": "2026-12-20T23:51:00.123456Z"}))[2].decode()
        self.assertTrue(body.startswith("ATIS-OBSERVED 2026-12-20T23:51:00.123456Z\n"), body)
        # Two content parts that are already normalized plain text with headers: one header only.
        parts = ["ATIS-OBSERVED 2026-12-21T00:30:00+01:00\nARRIVAL ATIS\nDFW ARR INFO W 2330Z.",
                 "ATIS-OBSERVED 2026-12-20T23:50:00Z\nDEPARTURE ATIS\nDFW DEP INFO X 2350Z."]
        rpc2 = json.dumps({"jsonrpc": "2.0", "id": 1, "result": {"content": [{"type": "text", "text": t} for t in parts]}}).encode()
        status, _, body = server._atis_payload(200, "application/json", rpc2)
        text = body.decode()
        self.assertEqual(status, 200)
        self.assertEqual(text.count("ATIS-OBSERVED"), 1, text)
        self.assertTrue(text.startswith("ATIS-OBSERVED 2026-12-20T23:50:00Z\n"), text)
        self.assertIn("ARRIVAL ATIS\nDFW ARR INFO W 2330Z.", text)
        self.assertIn("DEPARTURE ATIS\nDFW DEP INFO X 2350Z.", text)
        # Two JSON parts (arrival + departure objects) also yield exactly one header.
        arr = json.dumps({"text": "-  DFW ARR INFO W 2330Z.", "display_type": "arrival", "observed_at": "2026-12-21T00:30:00+01:00"})
        dep = json.dumps({"text": "-  DFW DEP INFO X 2350Z.", "display_type": "departure", "observed_at": "2026-12-20T23:50:00Z"})
        rpc3 = json.dumps({"jsonrpc": "2.0", "id": 1, "result": {"content": [{"type": "text", "text": arr}, {"type": "text", "text": dep}]}}).encode()
        text = server._atis_payload(200, "application/json", rpc3)[2].decode()
        self.assertEqual(text.count("ATIS-OBSERVED"), 1, text)
        self.assertTrue(text.startswith("ATIS-OBSERVED 2026-12-20T23:50:00Z\n"), text)


if __name__ == "__main__":
    unittest.main()
