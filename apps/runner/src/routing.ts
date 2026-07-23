import type { AppConfig, PipelineContext, RoleConfig, RoleId } from "@borge-labs/ai-dev-team-core";

export function routeRoleConfig(config: AppConfig, role: RoleId, roleConfig: RoleConfig, context: PipelineContext, purpose: string, focus: string | null): RoleConfig {
  const text = [context.originalPrompt, purpose, focus ?? ""].join("\n").toLowerCase();
  const rule = config.routing.rules.find((item) => {
    if (item.role && item.role !== role) return false;
    if (item.kind && item.kind !== roleConfig.kind) return false;
    const match = item.match;
    if (!match) return true;
    if (match.minPromptChars !== undefined && context.originalPrompt.length < match.minPromptChars) return false;
    if (match.maxPromptChars !== undefined && context.originalPrompt.length > match.maxPromptChars) return false;
    if (match.promptIncludes?.length && !match.promptIncludes.some((part) => text.includes(part.toLowerCase()))) return false;
    if (match.purposeIncludes?.length && !match.purposeIncludes.some((part) => purpose.toLowerCase().includes(part.toLowerCase()))) return false;
    return true;
  });
  if (!rule) return roleConfig;
  return {
    ...roleConfig,
    provider: rule.provider,
    model: rule.model,
    baseUrl: rule.baseUrl ?? roleConfig.baseUrl,
    baseUrlEnv: rule.baseUrlEnv ?? roleConfig.baseUrlEnv,
    apiKeyEnv: rule.apiKeyEnv ?? roleConfig.apiKeyEnv,
    thinkingLevel: rule.thinkingLevel ?? roleConfig.thinkingLevel
  };
}
