export interface ContextScope {
  repo?: string;
  ticket?: string;
  kinds?: string[];
}

export interface ContextHit {
  uri: string;
  title?: string;
  score?: number;
  snippet?: string;
  metadata?: Record<string, unknown>;
}

export interface ContextRange {
  start?: number;
  end?: number;
}

export interface ContextDocument {
  uri: string;
  content: string;
  metadata?: Record<string, unknown>;
}

export interface ContextProvider {
  search(query: string, scope: ContextScope): Promise<ContextHit[]>;
  read(uri: string, range?: ContextRange): Promise<ContextDocument>;
}

export class NoopContextProvider implements ContextProvider {
  async search(_query: string, _scope: ContextScope): Promise<ContextHit[]> {
    return [];
  }

  async read(uri: string, _range?: ContextRange): Promise<ContextDocument> {
    return { uri, content: "" };
  }
}

export function contextProviderFromConfig(provider: "builtin" | "mfs" | "both"): ContextProvider {
  if (provider === "mfs" || provider === "both") {
    return new NoopContextProvider();
  }
  return new NoopContextProvider();
}
