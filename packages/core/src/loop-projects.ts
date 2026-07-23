import type { LoopProjectStatus } from "./types.js";

export interface LoopProjectFieldDiscovery {
  projectId: string | null;
  statusFieldId: string | null;
  fields: Record<string, string>;
  missingFields: string[];
}

export interface LoopProjectGateway {
  discoverFields(requiredFields: string[]): Promise<LoopProjectFieldDiscovery>;
  updateStatus(itemId: string, status: LoopProjectStatus | string): Promise<{ updated: boolean; reason?: string }>;
}

export interface LoopProjectStatusSyncResult {
  attempted: boolean;
  updated: boolean;
  status: string;
  reason?: string;
}

export async function discoverLoopProjectFields(
  gateway: LoopProjectGateway,
  requiredFields = ["Status", "Repo", "Issue Type", "Risk", "Spec Level", "Agent Profile", "Executor", "Cost Cap", "Human Gate", "Run ID", "PR", "Last Agent Result"]
): Promise<LoopProjectFieldDiscovery> {
  return gateway.discoverFields(requiredFields);
}

export async function syncLoopProjectStatus(
  gateway: LoopProjectGateway,
  itemId: string | null | undefined,
  status: LoopProjectStatus | string
): Promise<LoopProjectStatusSyncResult> {
  if (!itemId) return { attempted: false, updated: false, status, reason: "missing_project_item" };
  try {
    const result = await gateway.updateStatus(itemId, status);
    return { attempted: true, updated: result.updated, status, reason: result.reason };
  } catch (error) {
    return {
      attempted: true,
      updated: false,
      status,
      reason: error instanceof Error ? error.message : "project_status_update_failed"
    };
  }
}

export class InMemoryLoopProjectGateway implements LoopProjectGateway {
  readonly updates: Array<{ itemId: string; status: string }> = [];

  constructor(private readonly fields: Record<string, string> = { Status: "status-field" }) {}

  async discoverFields(requiredFields: string[]): Promise<LoopProjectFieldDiscovery> {
    return {
      projectId: "project-memory",
      statusFieldId: this.fields.Status ?? null,
      fields: this.fields,
      missingFields: requiredFields.filter((field) => !this.fields[field])
    };
  }

  async updateStatus(itemId: string, status: string): Promise<{ updated: boolean; reason?: string }> {
    this.updates.push({ itemId, status });
    return { updated: true };
  }
}
