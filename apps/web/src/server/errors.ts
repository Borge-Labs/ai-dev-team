import type express from "express";
import { ApprovalDecisionError } from "./approvals.js";

export function webErrorHandler(
  error: unknown,
  _request: express.Request,
  response: express.Response,
  _next: express.NextFunction
): void {
  if (error instanceof ApprovalDecisionError) {
    response.status(error.status).json({ error: error.code, message: error.message });
    return;
  }
  // Preserve diagnostic detail in the operator-controlled log, never in the
  // browser response where database, filesystem, or provider errors can leak.
  console.error(error);
  response.status(500).json({ error: "internal_server_error" });
}
