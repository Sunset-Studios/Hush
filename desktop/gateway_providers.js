const catalogs = {
  gemini: {
    url: "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000",
    headers: (key) => ({ "x-goog-api-key": key }),
    models: (page) =>
      page.models
        ?.filter(
          (model) =>
            model.supportedGenerationMethods?.includes("generateContent") &&
            !/(?:^|-)(?:tts|image|live|embedding|robotics-er)(?:-|$)/i.test(model.name)
        )
        .map((model) => model.name.replace(/^models\//, "")),
    cursor: (page) => page.nextPageToken,
    parameter: "pageToken",
  },
  openai: {
    url: "https://api.openai.com/v1/models",
    headers: (key) => ({ Authorization: `Bearer ${key}` }),
    models: (page) =>
      page.data
        ?.map((model) => model.id)
        .filter(
          (id) =>
            /^(?:ft:)?(?:gpt-|chatgpt-|o\d)/.test(id) &&
            !/(?:^|-)(?:audio|realtime|transcribe|tts|image|embedding|moderation|codex|deep-research|search|instruct|pro)(?:-|$)/.test(
              id
            )
        ),
  },
  anthropic: {
    url: "https://api.anthropic.com/v1/models?limit=1000",
    headers: (key) => ({ "x-api-key": key, "anthropic-version": "2023-06-01" }),
    models: (page) => page.data?.map((model) => model.id),
    cursor: (page) => page.has_more && page.last_id,
    parameter: "after",
  },
};

export async function discover_models(provider, key, signal) {
  if (!Object.hasOwn(catalogs, provider)) throw new Error("Unknown model provider.");
  if (!key || /\s/.test(key)) throw new Error("Enter a valid API key.");
  const catalog = catalogs[provider];
  const url = new URL(catalog.url);
  const models = new Set();
  const cursors = new Set();
  const options = {
    headers: catalog.headers(key),
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
  };
  while (true) {
    const response = await fetch(url, options).catch(() => {
      throw new Error("Could not reach the provider. Check your connection.");
    });
    if ([400, 401, 403].includes(response.status))
      throw new Error("Check your API key and model list permissions.");
    if (!response.ok) throw new Error(`Model discovery failed (HTTP ${response.status}).`);
    const page = await response.json();
    for (const id of catalog.models(page) ?? []) {
      if (id && !id.includes("*")) models.add(id);
    }
    const cursor = catalog.cursor?.(page);
    if (!cursor) break;
    if (cursors.has(cursor)) throw new Error("Provider returned a repeated page.");
    cursors.add(cursor);
    url.searchParams.set(catalog.parameter, cursor);
  }
  if (!models.size) throw new Error("No compatible chat models found for this key.");
  return [...models].map((id) => `${provider}/${id}`);
}
