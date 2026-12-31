#!/usr/bin/env bash
set -euo pipefail

work=$(mktemp -d)
cleanup() {
  if [[ -n ${server_pid:-} ]]; then
    kill "$server_pid" 2>/dev/null || true
    wait "$server_pid" || true
  fi
  if [[ -f "$work/server.log" ]]; then tail -90 "$work/server.log"; fi
  rm -rf "$work"
}
trap cleanup EXIT

download() {
  curl --fail --silent --show-error --location --retry 3 "$1" -o "$work/$2"
  echo "$3  $work/$2" | shasum -a 256 -c -
}

download https://github.com/ggml-org/llama.cpp/releases/download/b9000/llama-b9000-bin-macos-arm64.tar.gz \
  server.tar.gz e4531e819dd9fe4add199db998df55cf8bd20e18a67cbd1449b49409dc01c642
model=qwen2.5-coder-3b
download https://huggingface.co/Qwen/Qwen2.5-Coder-3B-Instruct-GGUF/resolve/f74adce6aa16316c625447af059dbebe4983757c/qwen2.5-coder-3b-instruct-q4_k_m.gguf \
  model.gguf 724fb256bec1ff062b2f65e4569e871ad2e95ab2a3989723d1769c54294730b7
tar -xzf "$work/server.tar.gz" -C "$work" --strip-components 1

# Start each route with the same empty model context and seed.
run_route() {
  "$work/llama-server" -m "$work/model.gguf" -a "$model" --port 18085 \
    -c 4096 -b 256 -ub 128 -np 1 -ngl 0 --temp 0 --seed 42 -t 2 -tb 2 --no-repack >"$work/server.log" 2>&1 &
  server_pid=$!
  for attempt in {1..90}; do
    if ! kill -0 "$server_pid" 2>/dev/null; then break; fi
    if curl -fs http://127.0.0.1:18085/health >/dev/null; then
      export HUSH_CONTEXT_TOKENS=4096 HUSHC_BIN="$PWD/compiler/target/debug/hushc"
      if [[ ${HUSHC_EVOLUTION:-} == migration || ${HUSHC_EVOLUTION:-} == schema || ${HUSHC_EVOLUTION:-} == transaction || ${HUSHC_EVOLUTION:-} == history ]]; then
        local extra=""
        if [[ $HUSHC_EVOLUTION != migration ]]; then extra=--$HUSHC_EVOLUTION; fi
        HUSHC_EVIDENCE="$HUSHC_EVIDENCE/collections" HUSHC_JSON_MODE=1 HUSHC_MODEL="$model" node tools/tests/hushc_live_migration.mjs $extra
        HUSHC_EVIDENCE="$HUSHC_EVIDENCE/foreign" HUSHC_JSON_MODE=1 HUSHC_MODEL="$model" node tools/tests/hushc_live_migration.mjs $extra --foreign
      elif [[ ${HUSHC_EVOLUTION:-} == physics ]]; then
        HUSHC_JSON_MODE=1 HUSHC_MODEL="$model" node tools/tests/hushc_live_physics.mjs
      elif [[ ${HUSHC_EVOLUTION:-} == sandbox ]]; then
        HUSHC_MODEL="$model" HUSHC_BRIEF="$RUNNER_TEMP/offline-examples/sandbox/Canvas.md" node tools/tests/hushc_live_sandbox.mjs
      elif [[ -n ${HUSHC_EVOLUTION:-} ]]; then
        node tools/tests/hushc_live_evolution.mjs
      else
        node tools/tests/hushc_live.mjs "$@"
      fi
      grep 'POST /v1/chat/completions' "$work/server.log"
      kill "$server_pid"
      wait "$server_pid" || true
      server_pid=
      return 0
    fi
    sleep 1
  done
  return 1
}

echo "Direct Hush gateway"
run_route --direct
[[ -z ${HUSHC_EVOLUTION:-} ]] || exit 0
echo "Hush with LiteLLM"
run_route
