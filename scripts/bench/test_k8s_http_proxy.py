import base64
import json
import unittest

from k8s_http_proxy import build_kubectl_command, encode_proxy_request


class K8sHttpProxyTest(unittest.TestCase):
    def test_authorization_is_sent_only_in_stdin_envelope(self):
        authorization = "Bearer private-test-token"
        command = build_kubectl_command("bench", "runner-0", "runner")
        envelope = encode_proxy_request(
            "POST",
            "/v1/messages?stream=false",
            "http://provider.internal",
            "application/json",
            authorization,
            b'{"hello":"world"}',
        )

        self.assertNotIn(authorization, "\0".join(command))
        payload = json.loads(envelope)
        self.assertEqual(payload["authorization"], authorization)
        self.assertEqual(base64.b64decode(payload["bodyBase64"]), b'{"hello":"world"}')

    def test_missing_authorization_remains_missing(self):
        payload = json.loads(encode_proxy_request("GET", "/health", "http://service", None, None, b""))

        self.assertIsNone(payload["authorization"])
        self.assertEqual(payload["bodyBase64"], "")


if __name__ == "__main__":
    unittest.main()
