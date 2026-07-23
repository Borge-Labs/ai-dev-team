import type { SlashCommandConfig } from "./types.js";

export interface SlashExpansion {
  prompt: string;
  commandName: string | null;
  argumentsText: string;
}

export function expandSlashCommand(input: string, commands: SlashCommandConfig[]): SlashExpansion {
  const trimmed = input.trim();
  const match = trimmed.match(/^\/([a-zA-Z0-9_.:-]+)(?:\s+([\s\S]*))?$/);
  if (!match) {
    return { prompt: input, commandName: null, argumentsText: "" };
  }
  const command = commands.find((item) => item.name === match[1]);
  if (!command) {
    return { prompt: input, commandName: null, argumentsText: "" };
  }
  const argumentsText = match[2]?.trim() ?? "";
  return {
    prompt: command.prompt
      .replaceAll("{{args}}", argumentsText)
      .replaceAll("{{input}}", argumentsText),
    commandName: command.name,
    argumentsText
  };
}
