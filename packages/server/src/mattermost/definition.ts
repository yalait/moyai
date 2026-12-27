import { defineChatSurface } from "../agentchat/definition.js"

export const mattermostDefinition = defineChatSurface({
  id: "mattermost",
  displayName: "Mattermost",
  capabilities: { ephemeral: false, threadStatus: "typing", editMessages: true },
  replyStyle: ({ delivery }) => [
    "Reply concisely in plain Markdown. Do not use Slack-specific syntax.",
    delivery === "thread"
      ? "Everyone in this channel can read your replies. Only the session owner can approve actions."
      : "This is a private chat with the session owner.",
  ],
})
