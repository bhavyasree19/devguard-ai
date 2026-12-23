const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1"]);

export class NonLocalOllamaBaseUrlError extends Error {
  constructor(baseUrl: string) {
    super(
      `Refusing to configure a DEVGUARD AI backend with a non-local Ollama base URL "${baseUrl}"; ` +
      "only localhost/127.0.0.1/::1 are permitted so no paid provider can ever be reached",
    );
    this.name = "NonLocalOllamaBaseUrlError";
  }
}

export function assertLocalOllamaBaseUrl(baseUrl: string): void {
  let hostname: string;
  try {
    hostname = new URL(baseUrl).hostname;
  } catch {
    throw new NonLocalOllamaBaseUrlError(baseUrl);
  }
  if (!LOCAL_HOSTNAMES.has(hostname)) {
    throw new NonLocalOllamaBaseUrlError(baseUrl);
  }
}
