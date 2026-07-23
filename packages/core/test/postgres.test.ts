import { describe, expect, it } from "vitest";
import { PostgresJobStore } from "../src/postgres.js";

describe("PostgresJobStore action approval transactions", () => {
  it.each(["aborted", "failed"])("rolls back approval when the locked job is %s", async (jobStatus) => {
    const fixture = postgresFixture(jobStatus);

    await expect(fixture.store.resolveActionApprovalById(
      fixture.approvalId,
      fixture.jobId,
      "approved",
      "admin",
      "Too late"
    )).resolves.toBeNull();

    expect(fixture.statements).toEqual(["BEGIN", "SELECT", "ROLLBACK"]);
    expect(fixture.selectSql).toContain("FOR UPDATE OF approvals, jobs");
    expect(fixture.selectSql).toContain("approvals.action IS NOT NULL");
  });

  it("commits an approved action for a locked completed job", async () => {
    const fixture = postgresFixture("completed");

    await expect(fixture.store.resolveActionApprovalById(
      fixture.approvalId,
      fixture.jobId,
      "approved",
      "admin",
      "Release approved"
    )).resolves.toMatchObject({ id: fixture.approvalId, status: "approved", action: "deploy" });

    expect(fixture.statements).toEqual(["BEGIN", "SELECT", "UPDATE", "COMMIT"]);
    expect(fixture.released()).toBe(true);
  });

  it("allows denial while the locked job is aborted", async () => {
    const fixture = postgresFixture("aborted");

    await expect(fixture.store.resolveActionApprovalById(
      fixture.approvalId,
      fixture.jobId,
      "denied",
      "admin",
      "Job stopped"
    )).resolves.toMatchObject({ id: fixture.approvalId, status: "denied", action: "deploy" });

    expect(fixture.statements).toEqual(["BEGIN", "SELECT", "UPDATE", "COMMIT"]);
  });
});

describe("PostgresJobStore failed-job retry transaction", () => {
  it("fails closed when the failed-status compare-and-set misses", async () => {
    const fixture = postgresRetryFixture(false);

    await expect(fixture.store.resetFailedJobForRetry(fixture.jobId, ["orchestrator"])).resolves.toBe(false);

    expect(fixture.statements).toEqual(["BEGIN", "JOB_CAS", "ROLLBACK"]);
    expect(fixture.jobCasSql).toContain("status = 'failed'");
  });

  it("queues, invalidates action approvals, and rebuilds steps in one transaction", async () => {
    const fixture = postgresRetryFixture(true);

    await expect(fixture.store.resetFailedJobForRetry(fixture.jobId, ["orchestrator", "reviewer"])).resolves.toBe(true);

    expect(fixture.statements).toEqual([
      "BEGIN",
      "JOB_CAS",
      "INVALIDATE_ACTION_APPROVALS",
      "DELETE_STEPS",
      "INSERT_STEP",
      "INSERT_STEP",
      "COMMIT"
    ]);
    expect(fixture.invalidationSql).toContain("action IS NOT NULL");
    expect(fixture.invalidationSql).toContain("status IN ('pending', 'approved')");
    expect(fixture.invalidationSql).toContain("system:retry");
  });
});

describe("PostgresJobStore pending action approval creation", () => {
  it("uses the partial unique key and reports a newly inserted approval", async () => {
    const fixture = postgresActionCreationFixture("inserted");

    const result = await fixture.store.getOrCreatePendingActionApproval({
      jobId: fixture.jobId,
      source: "web",
      action: "open_pull_request",
      requestedBy: "operator"
    });

    expect(result).toMatchObject({ created: true, approval: { jobId: fixture.jobId, action: "open_pull_request" } });
    expect(fixture.sql).toContain("ON CONFLICT (job_id, action)");
    expect(fixture.sql).toContain("action IS NOT NULL AND status = 'pending'");
  });

  it("returns the concurrent winner instead of creating a duplicate", async () => {
    const fixture = postgresActionCreationFixture("existing");

    const result = await fixture.store.getOrCreatePendingActionApproval({
      jobId: fixture.jobId,
      source: "web",
      action: "open_pull_request"
    });

    expect(result).toMatchObject({ created: false, approval: { id: fixture.existingApprovalId } });
  });
});

function postgresFixture(jobStatus: string) {
  const jobId = "11111111-1111-4111-8111-111111111111";
  const approvalId = "22222222-2222-4222-8222-222222222222";
  const statements: string[] = [];
  let selectSql = "";
  let wasReleased = false;
  const approvalRow = {
    id: approvalId,
    job_id: jobId,
    status: "pending",
    source: "web",
    action: "deploy",
    external_id: null,
    requested_by: "operator",
    decided_by: null,
    reason: null,
    metadata: {},
    created_at: new Date("2026-01-01T00:00:00.000Z"),
    decided_at: null
  };
  const client = {
    async query(sql: string, values?: unknown[]) {
      const normalized = sql.trim();
      if (normalized === "BEGIN" || normalized === "COMMIT" || normalized === "ROLLBACK") {
        statements.push(normalized);
        return { rowCount: null, rows: [] };
      }
      if (normalized.startsWith("SELECT approvals.*")) {
        statements.push("SELECT");
        selectSql = normalized;
        return { rowCount: 1, rows: [{ ...approvalRow, job_status: jobStatus }] };
      }
      if (normalized.startsWith("UPDATE approvals")) {
        statements.push("UPDATE");
        return {
          rowCount: 1,
          rows: [{
            ...approvalRow,
            status: values?.[2],
            decided_by: values?.[3],
            reason: values?.[4],
            decided_at: new Date("2026-01-01T00:01:00.000Z")
          }]
        };
      }
      throw new Error(`Unexpected SQL in test: ${normalized}`);
    },
    release() {
      wasReleased = true;
    }
  };
  const store = new PostgresJobStore("postgres://unused");
  (store as unknown as { pool: { connect(): Promise<typeof client> } }).pool = {
    connect: async () => client
  };
  return {
    store,
    jobId,
    approvalId,
    statements,
    get selectSql() { return selectSql; },
    released: () => wasReleased
  };
}

function postgresRetryFixture(transitioned: boolean) {
  const jobId = "33333333-3333-4333-8333-333333333333";
  const statements: string[] = [];
  let jobCasSql = "";
  let invalidationSql = "";
  const client = {
    async query(sql: string) {
      const normalized = sql.trim();
      if (normalized === "BEGIN" || normalized === "COMMIT" || normalized === "ROLLBACK") {
        statements.push(normalized);
        return { rowCount: null, rows: [] };
      }
      if (normalized.startsWith("UPDATE jobs SET status = 'queued'")) {
        statements.push("JOB_CAS");
        jobCasSql = normalized;
        return { rowCount: transitioned ? 1 : 0, rows: transitioned ? [{ id: jobId }] : [] };
      }
      if (normalized.startsWith("UPDATE approvals")) {
        statements.push("INVALIDATE_ACTION_APPROVALS");
        invalidationSql = normalized;
        return { rowCount: 1, rows: [] };
      }
      if (normalized.startsWith("DELETE FROM job_steps")) {
        statements.push("DELETE_STEPS");
        return { rowCount: 1, rows: [] };
      }
      if (normalized.startsWith("INSERT INTO job_steps")) {
        statements.push("INSERT_STEP");
        return { rowCount: 1, rows: [] };
      }
      throw new Error(`Unexpected SQL in retry test: ${normalized}`);
    },
    release() {}
  };
  const store = new PostgresJobStore("postgres://unused");
  (store as unknown as { pool: { connect(): Promise<typeof client> } }).pool = {
    connect: async () => client
  };
  return {
    store,
    jobId,
    statements,
    get jobCasSql() { return jobCasSql; },
    get invalidationSql() { return invalidationSql; }
  };
}

function postgresActionCreationFixture(resultKind: "inserted" | "existing") {
  const jobId = "44444444-4444-4444-8444-444444444444";
  const existingApprovalId = "55555555-5555-4555-8555-555555555555";
  let sql = "";
  const store = new PostgresJobStore("postgres://unused");
  (store as unknown as { pool: { query(statement: string, values: unknown[]): Promise<unknown> } }).pool = {
    async query(statement: string, values: unknown[]) {
      sql = statement;
      const proposedId = String(values[0]);
      return {
        rowCount: 1,
        rows: [{
          id: resultKind === "inserted" ? proposedId : existingApprovalId,
          job_id: jobId,
          status: "pending",
          source: "web",
          action: "open_pull_request",
          external_id: null,
          requested_by: "operator",
          decided_by: null,
          reason: null,
          metadata: {},
          created_at: new Date("2026-01-01T00:00:00.000Z"),
          decided_at: null
        }]
      };
    }
  };
  return {
    store,
    jobId,
    existingApprovalId,
    get sql() { return sql; }
  };
}
