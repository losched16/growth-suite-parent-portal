# LOCAL e2e env. Fictional values only. No production credentials.
export DATABASE_URL="postgres://postgres@127.0.0.1:55432/votel_e2e"
export PARENT_SESSION_SECRET="e2e-only-session-secret-not-for-prod-0123456789abcdef"
export ENCRYPTION_KEY="0000000000000000000000000000000000000000000000000000000000000000"
export CRON_SECRET="e2e-cron"
export VOTEL_PORTAL_POC=true
export VOTEL_WRITES_ENABLED=true
export VOTEL_WRITE_ALLOWLIST="8369e2c4-4f66-41c4-8f0f-98684d69815f"
export VOTEL_API_KEY="e2e-fake-key"
export VOTEL_API_BASE="http://127.0.0.1:4010/api"
export PARENT_PORTAL_BASE_URL="http://127.0.0.1:3100"
unset NODE_USE_ENV_PROXY HTTPS_PROXY HTTP_PROXY https_proxy http_proxy
export NO_PROXY=127.0.0.1,localhost
export VOTEL_WRITE_TYPES="text,phone"   # MOCK ONLY: exercises non-textarea types against the mock; hosted staging leaves this unset until the live field-type plan is approved
export VOTEL_RECONCILE_SECRET="e2e-recon"
