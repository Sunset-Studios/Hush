#!/usr/bin/env bash
# Exercise the same Hush endpoint and fresh host for each pinned model.
set -euo pipefail
work=$(mktemp -d)
cleanup() {
  if [[ -n ${pid:-} ]]; then
    kill "$pid" 2>/dev/null || true
    wait "$pid" || true
  fi
  tail -20 "$work/server.log" || true
  rm -rf "$work"
}
trap cleanup EXIT
fetch() {
  curl -fsSL --retry 3 "$1" -o "$work/$2"
  echo "$3  $work/$2" | shasum -a 256 -c -
}
case "$1" in
  qwen3.5-9b) repo=qwen3.5; digest=02d45dc1cf451ba2475ac33b301c2dd8f985abe4c182ce04a1f2f5bf0260278d ;;
  qwen2.5-coder-7b) repo=qwen2.5-coder; digest=60e05f2100071479f596b964f89f510f057ce397ea22f2833a0cfe029bfc2463 ;;
  *) echo "Unknown model" >&2; exit 1 ;;
esac
fetch https://github.com/ggml-org/llama.cpp/releases/download/b9000/llama-b9000-bin-macos-arm64.tar.gz \
  server.tar.gz e4531e819dd9fe4add199db998df55cf8bd20e18a67cbd1449b49409dc01c642
fetch "https://registry.ollama.ai/v2/library/$repo/blobs/sha256:$digest" model.gguf "$digest"
tar -xzf "$work/server.tar.gz" -C "$work" --strip-components 1
"$work/llama-server" -m "$work/model.gguf" -a "$1" --port 18085 -c 12288 -np 1 -ngl 0 \
  --temp 0.55 --repeat-penalty 1.06 --seed 42 --reasoning off -t 3 --timeout 900 >"$work/server.log" 2>&1 &
pid=$!
for attempt in {1..120}; do
  kill -0 "$pid" || exit 1
  if curl -fs http://127.0.0.1:18085/health >/dev/null; then
    export HUSHC_BIN="$PWD/compiler/target/debug/hushc" HUSH_CONTEXT_TOKENS=12288 HUSHC_STREAM=1
    node tools/tests/hushc_live_transport.mjs "$2" "$1" "${3:---compare}"
    exit 0
  fi
  sleep 1
done
exit 1
