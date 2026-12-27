import type { PairingManager } from "./pairing.js";

/** Commands handled in app.ts. Plugins add their own. */
export const BUILTIN_COMMANDS = ["/status", "/wyd", "/plugins", "/restart", "/help"];

/** Commands that change the agent, so a shared room can't hit several agents with one message. */
const DIRECT_ONLY = ["/restart"];

/** Who sent a command and where. */
export interface CommandSender {
  userId: string;
  interface: string;
  /** Came from the web UI, TUI or CLI, which only the operator can reach. */
  trusted?: boolean;
  /** Sent in a one-to-one conversation. Unset counts as a shared room. */
  isDirect?: boolean;
}

/**
 * Check a chat command before it runs. Only operators can run commands, and
 * `/restart` only in a DM. Returns null when it may run, otherwise the reply:
 * NO_REPLY in shared rooms, so nobody can make the agent post there.
 */
export function refuseCommand(
  cmd: string,
  sender: CommandSender,
  pairing: Pick<PairingManager, "isOperator">,
  operators: string[],
): string | null {
  if (sender.trusted) return null;
  if (!pairing.isOperator(sender.userId, sender.interface, operators)) {
    return sender.isDirect ? "Only the agent's operator can run commands." : "NO_REPLY";
  }
  if (DIRECT_ONLY.includes(cmd) && !sender.isDirect) return `\`${cmd}\` only works in a DM with me.`;
  return null;
}
