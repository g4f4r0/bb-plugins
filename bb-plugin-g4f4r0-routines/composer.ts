import type {
  ComposerCustomization,
  ComposerDraftReplacement,
  ComposerDraftSnapshot,
} from "@get-bb/plugin-sdk/app";

export const CREATE_ROUTINE_PROMPT = "Create a new bb routine to ";

export function withCreateRoutinePrompt(
  draft: ComposerDraftSnapshot,
): ComposerDraftReplacement {
  const leadingCommand = draft.mentions.find(
    (mention) => mention.kind === "command" && mention.from === 0,
  );
  const rest = draft.text.slice(leadingCommand?.to ?? 0).trimStart();
  const body = rest.startsWith(CREATE_ROUTINE_PROMPT)
    ? rest.slice(CREATE_ROUTINE_PROMPT.length)
    : rest;
  const removed = draft.text.length - body.length;
  const shift = CREATE_ROUTINE_PROMPT.length - removed;
  return {
    text: `${CREATE_ROUTINE_PROMPT}${body}`,
    mentions: draft.mentions
      .filter((mention) => mention.from >= removed)
      .map((mention) => ({
        ...mention,
        from: mention.from + shift,
        to: mention.to + shift,
      })),
  };
}

export const composerCustomization: ComposerCustomization = {
  id: "create-routine",
  plusMenu: [
    {
      id: "routine",
      label: "Routine",
      icon: "Repeat",
      run: ({ composer }) => composer.replace(withCreateRoutinePrompt),
    },
  ],
};
