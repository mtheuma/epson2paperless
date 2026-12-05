// A throwaway self-signed EC P-256 certificate and its key, for loopback TLS
// servers in tests (the same shape of cert a printer presents). It protects
// nothing: it was generated for this file and is used nowhere else.
export const TEST_TLS_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgnl+m0idGKNBwwNQD
yZgIbrBX3PE6XsGzNPlTJq3eslehRANCAATQRB0QTp6e4G6SjwmojIW5s/qRAzpt
qlUdKFiOnSfjOc/mCxQK2sstMKSjp+w1z3qCceWk46u7XDf2I+tS9ns4
-----END PRIVATE KEY-----
`;

export const TEST_TLS_CERT = `-----BEGIN CERTIFICATE-----
MIIBjDCCATOgAwIBAgIUd0WPOxfP1ImmxgpNpoVLh0SuEpgwCgYIKoZIzj0EAwIw
GzEZMBcGA1UEAwwQam9iLWNvbnRyb2wtdGVzdDAgFw0yNjEyMDUxNDQzNDNaGA8y
MTI2MTExMTE0NDM0M1owGzEZMBcGA1UEAwwQam9iLWNvbnRyb2wtdGVzdDBZMBMG
ByqGSM49AgEGCCqGSM49AwEHA0IABNBEHRBOnp7gbpKPCaiMhbmz+pEDOm2qVR0o
WI6dJ+M5z+YLFArayy0wpKOn7DXPeoJx5aTjq7tcN/Yj61L2ezijUzBRMB0GA1Ud
DgQWBBSLFJmJI3Qq2OUQeoas9cQA36KUZjAfBgNVHSMEGDAWgBSLFJmJI3Qq2OUQ
eoas9cQA36KUZjAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49BAMCA0cAMEQCIHyh
ysbLOaug7AW2OovwlIG3BlAwsnQderoAg168Ng6NAiAFndpRKMLcjIWR4C5VbH7k
p23hRMnLG9r/rOspvx1U+w==
-----END CERTIFICATE-----
`;

/** Colon-hex sha256 of TEST_TLS_CERT, in the PRINTER_CERT_FINGERPRINT form. */
export const TEST_TLS_FINGERPRINT =
  "75:F1:B7:C8:7D:CA:3A:E4:D4:81:9C:7E:E3:AB:F7:11:5F:97:08:5B:C4:0C:C0:E7:2B:34:DB:9A:CE:63:D6:94";
