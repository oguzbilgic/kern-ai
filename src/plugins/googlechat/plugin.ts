import type { KernPlugin } from "../types.js";
import { googleChatTool, setGoogleChatClient } from "./tools.js";
import { log } from "../../log.js";

export { setGoogleChatClient, getGoogleChatClient } from "./tools.js";

export const googleChatPlugin: KernPlugin = {
  name: "googlechat",

  tools: {
    googlechat: googleChatTool,
  },

  toolDescriptions: {
    googlechat:
      "Inspect and act in Google Chat: list spaces, read history, react, list members, create spaces, add members, upload files, or call the Chat API directly.",
  },

  async onStartup() {
    // Client is set by GoogleChatInterface when it starts.
    log("googlechat", "googlechat plugin registered");
  },

  async onShutdown() {
    setGoogleChatClient(null);
  },
};
