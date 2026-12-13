/**
 * Command routing module for handling WebSocket commands
 */

import { CommandHandler } from "./command-handler";
import { WebSocketServer } from "./websocket-server";
import { CommandMessage, CommandResult } from "./types";
import * as vscode from "vscode";
import { REMOTE_ACTIONS, remoteCommandError } from "./command-policy";
import { AgentsWindow, CHAT_CHANGED, SidebarGroup, SidebarRow } from "./cdp/agents-window";
import { ChatWatcher } from "./chat-watcher";
import { TranscriptIndex } from "./transcripts/transcript-index";
import { WorkspaceDiff, diffFromSnippets } from "./transcripts/workspace-diff";
import { editSnippets } from "./transcripts/transcript-index";
import { CliChatService } from "./cli-chat-service";
import { TerminalService } from "./terminal/terminal-service";

export interface ChatServices {
  index: TranscriptIndex;
  diff: WorkspaceDiff;
  watcher: ChatWatcher;
  agents: () => AgentsWindow | null;
  remoteActionsEnabled: () => boolean;
  /** Whether Cursor was started with session control (CDP) reachable. */
  sessionControl?: () => boolean;
  /** This editor build refuses to start with session control at all (see refusesDebuggingPort). */
  sessionControlRefused?: () => boolean;
  /** The last sidebar read live, so pins and groups survive while the Agents window can't be read. */
  sidebarCache?: { load(): SidebarSnapshot | null; save(snapshot: SidebarSnapshot): void };
}

export interface SidebarSnapshot {
  rows: SidebarRow[];
  groups: SidebarGroup[];
  at: number;
}

const SIDEBAR_SNAPSHOT_ROWS = 300;
/** Chat commands that `backend: "cli"` (the app's `source: "cli"` tag) sends to Cursor CLI chats instead of the Agents window. */
const CLI_CHAT_COMMANDS = new Set([
  "list_chats", "get_chat", "watch_chat", "unwatch_chat", "watch_chats", "agent_prompt", "agent_stop", "get_file_diff",
  "list_models", "set_model", "set_mode",
]);

const TERMINAL_COMMANDS = new Set(["term_list", "term_open", "term_input", "term_resize", "term_detach", "term_close"]);

export const SESSION_CONTROL_OFF =
  "Session control is off on your Mac. In Cursor, run “Cursor Remote: Restart Cursor with Session Control”, then try again.";
export const SESSION_CONTROL_REFUSED =
  "This build of Cursor doesn't allow session control, so Agents chats can't be controlled remotely. Use CLI chats instead.";
export const REMOTE_ACTIONS_OFF = "Remote actions are turned off on this Mac (cursorRemote.remoteActions)";
export const AGENTS_WINDOW_CLOSED =
  "The Cursor Agents window isn't open on your Mac. Open it in Cursor, then try again.";

export function channelOf(clientId: string | undefined): "relay" | "telegram" | "local" {
  if (clientId?.startsWith("relay:")) return "relay";
  if (clientId?.startsWith("telegram:")) return "telegram";
  return "local";
}

export class CommandRouter {
  private commandHandler: CommandHandler;
  private wsServer: WebSocketServer;
  private outputChannel: vscode.OutputChannel;
  private chat: ChatServices | null = null;
  private cliChats: CliChatService | null = null;
  private terminals: TerminalService | null = null;

  setChatServices(services: ChatServices | null): void {
    this.chat = services;
  }

  setCliChats(service: CliChatService | null): void {
    this.cliChats = service;
  }

  setTerminals(service: TerminalService | null): void {
    this.terminals = service;
  }

  private audit(command: CommandMessage, ok: boolean, detail = ""): void {
    this.auditAction(command.clientId, command.type, ok, detail, typeof command.chatId === "string" ? command.chatId : "-");
  }

  /** One line per remote action: channel, action, chat. Never includes prompt text or credentials. */
  auditAction(clientId: string | undefined, action: string, ok: boolean, detail = "", chatId = "-"): void {
    this.outputChannel.appendLine(
      `[${new Date().toISOString()}] [Audit] channel=${channelOf(clientId)} action=${action} chat=${chatId} result=${ok ? "ok" : "refused"}${detail ? ` ${detail}` : ""}`
    );
  }

  /** Unknown (no chat services yet) counts as off. */
  remoteActionsEnabled(): boolean {
    return this.chat?.remoteActionsEnabled() ?? false;
  }

  constructor(
    commandHandler: CommandHandler,
    wsServer: WebSocketServer,
    outputChannel: vscode.OutputChannel
  ) {
    this.commandHandler = commandHandler;
    this.wsServer = wsServer;
    this.outputChannel = outputChannel;
  }

  private log(message: string) {
    const timestamp = new Date().toLocaleTimeString();
    const logMessage = `[${timestamp}] ${message}`;
    this.outputChannel.appendLine(logMessage);
    console.log(logMessage);
  }

  private logError(message: string, error?: any) {
    const timestamp = new Date().toLocaleTimeString();
    const errorMsg = error instanceof Error ? error.message : "Unknown error";
    const logMessage = `[${timestamp}] ❌ ${message}: ${errorMsg}`;
    this.outputChannel.appendLine(logMessage);
    console.error(logMessage);
  }

  private extractExitCode(payload: Record<string, any>): number | null {
    const candidates = [
      payload.exit_code,
      payload.exitCode,
      payload.result?.exit_code,
      payload.result?.exitCode,
    ];
    for (const value of candidates) {
      if (typeof value === "number" && Number.isFinite(value)) {
        return value;
      }
    }
    return null;
  }

  /**
   * Handle incoming command
   */
  async handleCommand(command: CommandMessage): Promise<void> {
    if (!this.commandHandler || !this.wsServer) {
      return;
    }

    const commandId = command.id || Date.now().toString();
    command.id = commandId;
    this.log(
      `HandleCommand: type=${command.type}, clientId=${
        command.clientId || "none"
      }`
    );

    const startedAt = Date.now();
    try {
      const policyError = remoteCommandError(command);
      if (policyError) {
        if (REMOTE_ACTIONS.has(command.type)) this.audit(command, false, "policy");
        throw new Error(policyError);
      }
      if (REMOTE_ACTIONS.has(command.type) && this.chat && !this.chat.remoteActionsEnabled()) {
        this.audit(command, false, "disabled");
        throw new Error(REMOTE_ACTIONS_OFF);
      }
      let result: CommandResult | null = null;

      if (TERMINAL_COMMANDS.has(command.type)) {
        result = this.handleTerminal(command);
      } else if (command.backend === "cli" && CLI_CHAT_COMMANDS.has(command.type)) {
        result = await this.handleCliChat(command);
      } else switch (command.type) {
        case "insert_text":
          result = await this.handleInsertText(command);
          break;
        case "execute_command":
          result = await this.handleExecuteCommand(command);
          break;
        case "get_ai_response":
          result = await this.handleGetAIResponse();
          break;
        case "get_session_info":
          result = await this.handleGetSessionInfo(command);
          break;
        case "get_chat_history":
          result = await this.handleGetChatHistory(command);
          break;
        case "get_active_file":
          result = await this.handleGetActiveFile();
          break;
        case "save_file":
          result = await this.handleSaveFile();
          break;
        case "stop_prompt":
          result = await this.handleStopPrompt(command);
          break;
        case "execute_action":
          result = await this.handleExecuteAction(command);
          break;
        case "cdp_status":
        case "get_cdp_status":
          result = await this.handleCdpStatus(command);
          break;
        case "cdp_targets":
        case "get_cdp_targets":
          result = await this.handleCdpTargets(command);
          break;
        case "get_sessions":
        case "sessions":
          result = await this.handleGetSessions(command);
          break;
        case "get_agent_history":
        case "agent_history":
          result = await this.handleGetAgentHistory(command);
          break;
        case "open_agent_history":
          result = await this.handleOpenAgentHistory(command);
          break;
        case "select_session":
          result = await this.handleSelectSession(command);
          break;
        case "get_agent_state":
          result = await this.handleGetAgentState(command);
          break;
        case "get_agent_plan":
        case "get_plan":
          result = await this.handleGetAgentPlan(command);
          break;
        case "agent_prompt":
          result = await this.handleAgentPrompt(command);
          break;
        case "cli_prompt":
          result = await this.handleCliPrompt(command);
          break;
        case "approve_action":
        case "reject_action":
          result = await this.handleResolveRequest(command, command.type === "approve_action");
          break;
        case "list_chats":
          result = await this.handleListChats(command);
          break;
        case "get_chat":
          result = await this.handleGetChat(command);
          break;
        case "watch_chat":
          result = this.handleWatchChat(command);
          break;
        case "unwatch_chat":
          result = this.handleUnwatchChat(command);
          break;
        case "watch_chats":
          result = this.handleWatchChats(command);
          break;
        case "get_composer_state":
          result = await this.handleComposerState(command);
          break;
        case "list_models":
          result = await this.handleListModels(command);
          break;
        case "get_file_diff":
          result = await this.handleFileDiff(command);
          break;
        case "open_chat":
        case "new_chat":
        case "set_model":
        case "set_mode":
        case "agent_stop":
        case "chat_action":
          result = await this.handleAgentsAction(command);
          break;
        default:
          const errorMsg = `Unknown command type: ${command.type}`;
          this.log(errorMsg);
          console.warn("Unknown command type:", command.type);
          this.wsServer.send(
            this.serializeReply(command, {
              id: commandId,
              type: "command_result",
              success: false,
              command_type: command.type,
              duration_ms: Date.now() - startedAt,
              exit_code: 1,
              error_message: errorMsg,
              error: errorMsg,
            })
          );
          return;
      }

      if (result?.success && result.quiet) return;
      // Propagate result.success to the response's success
      const { success: resultSuccess = true, quiet: _quiet, ...resultWithoutSuccess } =
        result || { success: true };

      if (!resultSuccess) {
        const fallbackError =
          resultWithoutSuccess.error ||
          resultWithoutSuccess.message ||
          `Command ${command.type} failed`;
        const exitCode =
          this.extractExitCode(resultWithoutSuccess as Record<string, any>) ?? 1;
        const durationMs =
          typeof (resultWithoutSuccess as any).duration_ms === "number"
            ? ((resultWithoutSuccess as any).duration_ms as number)
            : Date.now() - startedAt;
        this.log(`Command ${command.type} failed: ${fallbackError}`);
        this.wsServer.send(
          this.serializeReply(command, {
            id: commandId,
            type: "command_result",
            success: false,
            command_type: command.type,
            ...resultWithoutSuccess,
            duration_ms: durationMs,
            exit_code: exitCode,
            error_message: String(fallbackError),
            ...(resultWithoutSuccess.error
              ? {}
              : { error: String(fallbackError) }),
          })
        );
        return;
      }

      // Send success response
      const successMsg = `Command ${command.type} executed successfully`;
      const durationMs =
        typeof (resultWithoutSuccess as any).duration_ms === "number"
          ? ((resultWithoutSuccess as any).duration_ms as number)
          : Date.now() - startedAt;
      const exitCode = this.extractExitCode(
        resultWithoutSuccess as Record<string, any>
      );
      this.log(successMsg);
      this.wsServer.send(
        this.serializeReply(command, {
          id: commandId,
          type: "command_result",
          success: true,
          command_type: command.type,
          ...resultWithoutSuccess,
          duration_ms: durationMs,
          exit_code: exitCode,
          error_message: null,
        })
      );
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : "Unknown error";
      this.logError("Error handling command", error);
      console.error("Error handling command:", error);
      this.wsServer.send(
        this.serializeReply(command, {
          id: commandId,
          type: "command_result",
          success: false,
          command_type: command.type,
          duration_ms: Date.now() - startedAt,
          exit_code: 1,
          error_message: errorMsg,
          error: errorMsg,
        })
      );
    }
  }

  /**
   * If raw Cursor stream JSON (system/user lines) arrives as text, extract only the user's message
   */
  private normalizePromptText(raw: string): string {
    const trimmed = (raw ?? "").trim();
    if (!trimmed) return trimmed;
    // Stream format with one JSON object per line: {"type":"system",...}\n{"type":"user","message":{...}}
    const lines = trimmed.split("\n").filter((line) => line.trim().length > 0);
    for (const line of lines) {
      try {
        const obj = JSON.parse(line.trim()) as {
          type?: string;
          message?: { content?: Array<{ type?: string; text?: string }> };
        };
        if (obj.type === "user" && obj.message?.content?.length) {
          for (const c of obj.message.content) {
            if (c.type === "text" && typeof c.text === "string" && c.text) {
              return c.text.trim();
            }
          }
        }
      } catch {
        // Not JSON; ignore
      }
    }
    // Whole text is a single JSON object (e.g. message.content[0].text)
    try {
      const obj = JSON.parse(trimmed) as {
        type?: string;
        message?: { content?: Array<{ type?: string; text?: string }> };
      };
      if (obj.type === "user" && obj.message?.content?.length) {
        for (const c of obj.message.content) {
          if (c.type === "text" && typeof c.text === "string" && c.text) {
            return c.text.trim();
          }
        }
      }
    } catch {
      // Not JSON; use the original text as-is
    }
    return trimmed;
  }

  /**
   * Handle insert_text command
   */
  private async handleInsertText(
    command: CommandMessage
  ): Promise<CommandResult> {
    try {
      const rawText = command.text ?? "";
      const text = this.normalizePromptText(rawText);
      if (rawText !== text && text) {
        this.log(
          `insert_text: extracted user text from stream JSON (length ${rawText.length} -> ${text.length})`
        );
      }
      this.log(
        `insert_text command - terminal: ${command.terminal}, prompt: ${
          command.prompt
        }, text length: ${text.length}, clientId: ${command.clientId || "none"}`
      );

      const isTerminal =
        command.terminal === true || command.terminal === "true";
      const isPrompt = command.prompt === true || command.prompt === "true";
      const execute = command.execute === true;

      if (isTerminal) {
        this.log("Routing to terminal");
        await this.commandHandler.insertToTerminal(text, execute);
        return {
          success: true,
          message: execute
            ? "Text sent to terminal and executed"
            : "Text sent to terminal",
        };
      } else if (isPrompt) {
        this.log("Routing to prompt");
        const newSession = command.newSession === true;
        const agentMode = command.agentMode || "auto";
        await this.commandHandler.insertToPrompt(
          text,
          execute,
          command.clientId,
          newSession,
          agentMode,
          command.senderDeviceId,
          "cli"
        );
        return {
          success: true,
          message: execute
            ? "Text inserted to prompt and executed"
            : "Text inserted to prompt",
        };
      } else {
        this.log("Routing to editor (fallback)");
        await this.commandHandler.insertText(text);
        return { success: true, message: "Text inserted" };
      }
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : "Unknown error";
      this.logError("Error in insert_text", error);
      return { success: false, error: errorMsg };
    }
  }

  /**
   * Handle execute_command
   */
  private async handleExecuteCommand(
    command: CommandMessage
  ): Promise<CommandResult> {
    const result = await this.commandHandler.executeCommand(
      command.command || "",
      ...(command.args || [])
    );
    return { success: true, result: result };
  }

  /**
   * Handle get_ai_response
   */
  private async handleGetAIResponse(): Promise<CommandResult> {
    const response = await this.commandHandler.getAIResponse();
    return { success: true, data: response };
  }

  /**
   * Handle get_session_info
   */
  private async handleGetSessionInfo(
    command: CommandMessage
  ): Promise<CommandResult> {
    const clientId = command.clientId;
    const sessionInfo = await this.commandHandler.getSessionInfo(clientId);
    return { success: true, data: sessionInfo };
  }

  /**
   * Handle get_chat_history
   */
  private async handleGetChatHistory(
    command: CommandMessage
  ): Promise<CommandResult> {
    const clientId = command.clientId;
    const sessionId = (command as any).sessionId as string | undefined;
    const relaySessionId = (command as any).relaySessionId as
      | string
      | undefined;
    const limit = ((command as any).limit as number | undefined) || 50;
    const history = await this.commandHandler.getChatHistory(
      clientId,
      sessionId,
      relaySessionId,
      limit
    );
    return { success: true, data: history };
  }

  /**
   * Handle get_active_file
   */
  private async handleGetActiveFile(): Promise<CommandResult> {
    const result = await this.commandHandler.getActiveFile();
    if (result) {
      return { success: true, ...result };
    }
    return { success: false, error: "No active file" };
  }

  /**
   * Handle save_file
   */
  private async handleSaveFile(): Promise<CommandResult> {
    const result = await this.commandHandler.saveFile();
    return result;
  }

  /**
   * Handle stop_prompt
   */
  private async handleStopPrompt(command: CommandMessage): Promise<CommandResult> {
    const result = await this.commandHandler.stopPrompt();
    this.audit(command, result.success);
    return result;
  }

  /**
   * Handle execute_action
   */
  private async handleExecuteAction(
    command: CommandMessage
  ): Promise<CommandResult> {
    const result = await this.commandHandler.executeAction(
      command.action || ""
    );
    return result;
  }

  private serializeReply(command: CommandMessage, payload: object): string {
    return JSON.stringify({ ...payload, clientId: command.clientId,
      targetDeviceId: command.senderDeviceId, correlationId: command.id });
  }

  private async handleCdpStatus(command: CommandMessage): Promise<CommandResult> {
    const status = await this.commandHandler.getCdpStatus();
    this.wsServer.send(this.serializeReply(command, status));
    return { success: true, data: status };
  }

  private async handleCdpTargets(command: CommandMessage): Promise<CommandResult> {
    const targets = await this.commandHandler.refreshCdpTargets();
    this.wsServer.send(this.serializeReply(command, { type: "cdp_targets", targets }));
    return { success: true, data: { targets } };
  }

  private async handleGetSessions(command: CommandMessage): Promise<CommandResult> {
    await this.commandHandler.refreshCdpTargets();
    const sessions = await this.commandHandler.listCdpSessions();
    this.wsServer.send(this.serializeReply(command, { type: "sessions", sessions }));
    const history = this.commandHandler.getCachedAgentHistory();
    this.wsServer.send(this.serializeReply(command, { type: "agent_history", ...history }));
    return { success: true, data: { sessions, history } };
  }

  private async handleGetAgentHistory(command: CommandMessage): Promise<CommandResult> {
    const history = await this.commandHandler.getAgentHistory();
    this.wsServer.send(this.serializeReply(command, { type: "agent_history", ...history }));
    return { success: true, data: history };
  }

  private async handleOpenAgentHistory(
    command: CommandMessage
  ): Promise<CommandResult> {
    const historyId = command.historyId || "";
    if (!historyId) {
      return { success: false, error: "historyId required" };
    }
    const result = await this.commandHandler.openAgentHistory(historyId);
    if (!result.ok) {
      return { success: false, error: result.error || "Failed to open history" };
    }
    return { success: true, data: result };
  }

  private async handleSelectSession(
    command: CommandMessage
  ): Promise<CommandResult> {
    const sessionId = command.sessionId || "";
    const ok = this.commandHandler.selectCdpSession(sessionId);
    if (!ok) {
      return { success: false, error: "Session not found" };
    }
    const state = await this.commandHandler.getAgentState(sessionId);
    if (state) {
      this.wsServer.send(
        this.serializeReply(command, {
          type: "agent_state",
          sessionId: state.id,
          state: state.state,
          messages: state.messages,
          plan: state.plan,
          pendingApproval: state.pendingApproval,
          title: state.title,
          workspace: state.workspace,
          model: state.model,
          fileChanges: state.fileChanges,
          activity: state.activity,
          latestMessage: state.latestMessage,
          latestActivity: state.latestActivity,
          lastActivity: state.lastActivity,
          capabilities: state.capabilities,
          extractionNotes: state.extractionNotes,
        })
      );
    }
    return { success: true, data: { sessionId } };
  }

  private async handleGetAgentState(
    command: CommandMessage
  ): Promise<CommandResult> {
    const state = await this.commandHandler.getAgentState(command.sessionId);
    if (!state) {
      return {
        success: false,
        error: SESSION_CONTROL_OFF,
      };
    }
    this.wsServer.send(
      this.serializeReply(command, {
        type: "agent_state",
        sessionId: state.id,
        state: state.state,
        messages: state.messages,
        plan: state.plan,
        pendingApproval: state.pendingApproval,
        title: state.title,
        workspace: state.workspace,
        model: state.model,
        fileChanges: state.fileChanges,
        activity: state.activity,
        latestMessage: state.latestMessage,
        latestActivity: state.latestActivity,
        lastActivity: state.lastActivity,
        capabilities: state.capabilities,
        extractionNotes: state.extractionNotes,
      })
    );
    return { success: true, data: state };
  }

  private async handleGetAgentPlan(
    command: CommandMessage
  ): Promise<CommandResult> {
    const state = await this.commandHandler.getAgentState(command.sessionId);
    const plan = state?.plan || { title: "", steps: [], available: false };
    this.wsServer.send(
      this.serializeReply(command, {
        type: "agent_plan",
        sessionId: state?.id || command.sessionId || null,
        plan,
      })
    );
    return { success: true, data: { plan } };
  }

  private async handleAgentPrompt(
    command: CommandMessage
  ): Promise<CommandResult> {
    const text = this.normalizePromptText(command.text || "");
    if (!text) {
      return { success: false, error: "Empty prompt" };
    }
    return this.handleChatPrompt(command, text);
  }

  private async handleCliPrompt(
    command: CommandMessage
  ): Promise<CommandResult> {
    const text = this.normalizePromptText(command.text || "");
    if (!text) {
      return { success: false, error: "Empty prompt" };
    }
    await this.commandHandler.insertToPrompt(
      text,
      true,
      command.clientId,
      command.newSession === true,
      command.agentMode || "auto",
      command.senderDeviceId,
      "cli"
    );
    return { success: true, message: "Prompt sent to Cursor CLI" };
  }

  /** Terminals on the computer (cursorRemote.remoteTerminal). Errors throw and reach the app as command_result. */
  private handleTerminal(command: CommandMessage): CommandResult {
    const terms = this.terminals;
    if (!terms) return { success: false, error: "Terminals are not available" };
    if (!command.clientId) return { success: false, error: "Unattributed terminal command" };
    const sub = { clientId: command.clientId, targetDeviceId: command.senderDeviceId };
    const reply = (payload: object) => this.wsServer.send(this.serializeReply(command, payload));
    const id = command.terminalId as string;
    switch (command.type) {
      case "term_list":
        terms.renewAll(sub);
        reply({ type: "terminals", terminals: terms.list(), unavailable: terms.unavailable() });
        return { success: true, quiet: true };
      case "term_open": {
        const opened = terms.open(sub, command.terminalId, command.cols, command.rows);
        this.auditAction(command.clientId, command.type, true, command.terminalId ? "attach" : "new", String(opened.terminalId));
        reply({ type: "term_opened", ...opened });
        return { success: true, quiet: true };
      }
      case "term_input":
        terms.input(sub, id, String(command.data));
        return { success: true, quiet: true };
      case "term_resize":
        terms.resize(id, command.cols, command.rows);
        return { success: true, quiet: true };
      case "term_detach":
        terms.detach(sub, command.terminalId);
        return { success: true, quiet: true };
      case "term_close": {
        const closed = terms.close(id);
        this.auditAction(command.clientId, command.type, closed, "", id);
        return closed ? { success: true, quiet: true } : { success: false, error: "This terminal has already ended" };
      }
    }
    return { success: false, error: `Unknown terminal command ${command.type}` };
  }

  /** Cursor CLI chats, answered in the same shapes as Agents-window chats and tagged `source: "cli"`. */
  private async handleCliChat(command: CommandMessage): Promise<CommandResult> {
    const cli = this.cliChats;
    if (!cli) return { success: false, error: "Cursor CLI chats are not available" };
    const sub = { clientId: command.clientId as string, targetDeviceId: command.senderDeviceId };
    const reply = (payload: object) => this.wsServer.send(this.serializeReply(command, { source: "cli", ...payload }));
    const chatId = typeof command.chatId === "string" ? command.chatId : "";
    switch (command.type) {
      case "list_chats": {
        const chats = cli.list(command.query);
        reply({ type: "chats", chats, groups: [], sidebar: true, offset: 0, hasMore: false });
        return { success: true, data: { count: chats.length } };
      }
      case "get_chat": {
        const page = await cli.page(chatId, command.before, command.limit);
        reply({ type: "chat", ...page });
        if (command.clientId && command.before == null) cli.watch(sub, chatId);
        return { success: true, data: { total: page.total } };
      }
      case "watch_chat":
        if (!command.clientId) return { success: false, error: "Unattributed watch" };
        cli.watch(sub, chatId);
        return { success: true, message: "Watching chat" };
      case "unwatch_chat":
        if (command.clientId) cli.unwatch(sub);
        return { success: true, message: "Stopped watching" };
      case "watch_chats":
        if (!command.clientId) return { success: false, error: "Unattributed watch" };
        cli.watchList(sub);
        return { success: true, message: "Watching chat statuses" };
      case "agent_prompt": {
        const text = this.normalizePromptText(command.text || "");
        if (!text) return { success: false, error: "Empty prompt" };
        if (!command.clientId) return { success: false, error: "Unattributed prompt" };
        const started = await cli.prompt(sub, text, command.newChat === true ? null : chatId, command.id);
        this.audit(command, true, command.newChat === true ? "cli-new-chat" : "cli");
        return { success: true, message: "Prompt sent to Cursor CLI", data: { chatId: started.chatId } };
      }
      case "agent_stop": {
        const stopped = cli.stop(chatId);
        this.audit(command, stopped, "cli");
        return stopped ? { success: true, message: "Stopping" } : { success: false, error: "This chat is not running" };
      }
      case "list_models": {
        const models = await cli.listModels();
        reply({ type: "models", models: models.map((m) => m.name) });
        return { success: true };
      }
      case "set_model":
      case "set_mode": {
        const target = chatId || null;
        if (command.type === "set_model") await cli.setModel(target, String(command.model));
        else cli.setMode(target, String(command.mode));
        this.audit(command, true, command.type === "set_model" ? `cli model=${String(command.model).slice(0, 40)}` : `cli mode=${command.mode}`);
        reply({ type: "composer_state", chatId: target, state: cli.composerFor(target) });
        return { success: true };
      }
      case "get_file_diff": {
        const { cwd, transcript } = await cli.folder(chatId);
        const file = String(command.path);
        let diff = cwd ? await this.requireChat().diff.fileDiff(cwd, file) : null;
        if (diff && "error" in diff) return { success: false, error: diff.error };
        if (!diff || !diff.diff) {
          const snippets = editSnippets(transcript, file);
          if (!diff && !snippets.length) return { success: false, error: "No diff available for this file" };
          if (snippets.length) diff = diffFromSnippets(cwd && file.startsWith(cwd + "/") ? file.slice(cwd.length + 1) : file, snippets);
        }
        reply({ type: "file_diff", chatId, ...diff });
        return { success: true };
      }
      default:
        return { success: false, error: `${command.type} is not available for CLI chats` };
    }
  }

  private requireChat(): ChatServices {
    if (!this.chat) throw new Error("Chat services are not available");
    return this.chat;
  }

  private requireAgents(): AgentsWindow {
    const chat = this.requireChat();
    const agents = chat.agents();
    if (!agents || !agents.attached) {
      throw new Error(chat.sessionControlRefused?.() ? SESSION_CONTROL_REFUSED
        : chat.sessionControl && !chat.sessionControl() ? SESSION_CONTROL_OFF : AGENTS_WINDOW_CLOSED);
    }
    return agents;
  }

  /** Sidebar rows (authoritative for groups, pinned and status) followed by transcript-only chats. */
  private async handleListChats(command: CommandMessage): Promise<CommandResult> {
    const chat = this.requireChat();
    const agents = chat.agents();
    if (command.expand === true && agents?.attached) await agents.expandMore();
    const sidebar = agents?.attached ? await agents.sidebar() : null;
    const live = !!sidebar?.ok;
    let snapshot: SidebarSnapshot | null = null;
    if (sidebar?.ok) {
      chat.sidebarCache?.save({ rows: sidebar.rows.slice(0, SIDEBAR_SNAPSHOT_ROWS), groups: sidebar.groups, at: Date.now() });
    } else {
      snapshot = chat.sidebarCache?.load() ?? null;
    }
    // A saved row's running or unread state is old news; only its place in the sidebar still holds.
    const rows: SidebarRow[] = sidebar?.ok
      ? sidebar.rows
      : (snapshot?.rows ?? []).map((r) => ({ ...r, status: "done", unread: false, active: false }));
    const listed = chat.index.list({ limit: 500, query: command.query });
    const byId = new Map(listed.chats.map((c) => [c.id, c]));
    const q = command.query?.trim().toLowerCase();
    const sidebarChats = rows
      .filter((r) => !q || r.title.toLowerCase().includes(q) || r.group.toLowerCase().includes(q))
      .map((r) => {
        const t = byId.get(r.id);
        return { ...r, repoName: t?.repoName ?? r.group, updatedAt: t?.updatedAt ?? null, inSidebar: true, hasTranscript: !!t };
      });
    const seen = new Set(rows.map((r) => r.id));
    const offset = Math.max(0, Number(command.offset) || 0);
    const limit = Math.min(200, Math.max(1, Number(command.limit) || 50));
    const others = listed.chats.filter((c) => !seen.has(c.id));
    const more = others.slice(offset, offset + limit).map((c) => ({
      id: c.id, title: c.title, time: "", group: c.repoName, pinned: false, status: "done",
      unread: false, active: false, repoName: c.repoName, updatedAt: c.updatedAt, inSidebar: false, hasTranscript: true,
    }));
    const payload = {
      type: "chats",
      chats: offset === 0 ? [...sidebarChats, ...more] : more,
      groups: sidebar?.ok ? sidebar.groups : snapshot?.groups ?? [],
      sidebar: live,
      sidebarSavedAt: live ? null : snapshot?.at ?? null,
      liveOff: live ? null : chat.sessionControlRefused?.() ? "session-control-refused"
        : chat.sessionControl && !chat.sessionControl() ? "session-control" : "agents-window",
      offset,
      hasMore: offset + limit < others.length,
      totalOthers: others.length,
    };
    this.wsServer.send(this.serializeReply(command, payload));
    return { success: true, data: { count: payload.chats.length } };
  }

  private async handleGetChat(command: CommandMessage): Promise<CommandResult> {
    const chat = this.requireChat();
    const chatId = command.chatId as string;
    const page = chat.index.get(chatId, { before: command.before, limit: command.limit });
    const agents = chat.agents();
    const composer = agents?.attached ? await agents.composerState() : null;
    const state = composer?.ok && composer.state.chatId === chatId ? composer.state : null;
    if (!page && !state) return { success: false, error: "Chat not found on this Mac" };
    this.wsServer.send(this.serializeReply(command, {
      type: "chat",
      chatId,
      chat: page?.chat ?? null,
      items: page?.items ?? [],
      total: page?.total ?? 0,
      hasOlder: page?.hasOlder ?? false,
      before: command.before ?? null,
      filesChanged: page?.filesChanged ?? [],
      composer: state,
    }));
    return { success: true, data: { total: page?.total ?? 0 } };
  }

  private handleWatchChat(command: CommandMessage): CommandResult {
    const chat = this.requireChat();
    if (!command.clientId) return { success: false, error: "Unattributed watch" };
    chat.watcher.watch(
      { clientId: command.clientId, targetDeviceId: command.senderDeviceId },
      command.chatId as string,
      Math.max(0, Number(command.fromTotal) || 0)
    );
    return { success: true, message: "Watching chat" };
  }

  private handleWatchChats(command: CommandMessage): CommandResult {
    if (!command.clientId) return { success: false, error: "Unattributed watch" };
    this.requireChat().watcher.watchList({ clientId: command.clientId, targetDeviceId: command.senderDeviceId });
    return { success: true, message: "Watching chat statuses" };
  }

  private handleUnwatchChat(command: CommandMessage): CommandResult {
    if (!command.clientId) return { success: false, error: "Unattributed unwatch" };
    this.requireChat().watcher.unwatch({ clientId: command.clientId, targetDeviceId: command.senderDeviceId });
    return { success: true, message: "Stopped watching" };
  }

  private async handleComposerState(command: CommandMessage): Promise<CommandResult> {
    const result = await this.requireAgents().composerState();
    if (!result.ok) return { success: false, error: result.error };
    this.wsServer.send(this.serializeReply(command, { type: "composer_state", chatId: result.state.chatId, state: result.state }));
    return { success: true };
  }

  private async handleListModels(command: CommandMessage): Promise<CommandResult> {
    const result = await this.requireAgents().listModels();
    if (!result.ok) return { success: false, error: result.error };
    this.wsServer.send(this.serializeReply(command, { type: "models", models: result.models }));
    return { success: true };
  }

  private async handleFileDiff(command: CommandMessage): Promise<CommandResult> {
    const chat = this.requireChat();
    const chatId = command.chatId as string;
    const file = String(command.path);
    const repo = chat.index.repoPath(chatId);
    let diff = await chat.diff.fileDiff(repo, file);
    if (diff && "error" in diff) return { success: false, error: diff.error };
    if (!diff || !diff.diff) {
      const snippets = chat.index.snippets(chatId, file);
      if (!diff && !snippets.length) return { success: false, error: "No diff available for this file" };
      if (snippets.length) {
        const rel = repo && file.startsWith(repo + "/") ? file.slice(repo.length + 1) : file;
        diff = diffFromSnippets(rel, snippets);
      }
    }
    this.wsServer.send(this.serializeReply(command, { type: "file_diff", chatId, ...diff }));
    return { success: true };
  }

  private async handleAgentsAction(command: CommandMessage): Promise<CommandResult> {
    const agents = this.requireAgents();
    const group = typeof command.group === "string" ? command.group : "";
    let result: { ok: boolean; error?: string; [k: string]: unknown };
    switch (command.type) {
      case "open_chat":
        result = await agents.openChat(command.chatId as string, group);
        break;
      case "new_chat":
        result = await agents.newChat();
        break;
      case "set_model":
        result = await agents.setModel(String(command.model), command.chatId, group);
        break;
      case "set_mode":
        result = await agents.setMode(String(command.mode), command.chatId, group);
        break;
      case "chat_action":
        result = await agents.rowAction(command.chatId as string, String(command.action));
        this.audit(command, result.ok, `action=${command.action}`);
        return result.ok ? { success: true, data: { action: command.action } } : { success: false, error: result.error };
      default:
        result = await agents.stop(command.chatId, group);
    }
    this.audit(command, result.ok, command.type === "set_model" ? `model=${String(command.model).slice(0, 40)}` :
      command.type === "set_mode" ? `mode=${command.mode}` : "");
    if (!result.ok) return { success: false, error: result.error || `${command.type} failed` };
    const state = await agents.composerState();
    if (state.ok) {
      this.wsServer.send(this.serializeReply(command, { type: "composer_state", chatId: state.state.chatId, state: state.state }));
    }
    return { success: true, data: { ...result, chatId: state.ok ? state.state.chatId : null } };
  }

  /** Approve/reject only the exact pending request the phone showed, in the chat it showed it for. */
  private async handleResolveRequest(command: CommandMessage, approve: boolean): Promise<CommandResult> {
    const agents = this.requireAgents();
    const result = await agents.resolve(command.requestId as string, approve, String(command.chatId ?? ""));
    if (!result.ok && result.error === CHAT_CHANGED) {
      this.audit(command, false, "chat-mismatch");
      return { success: false, error: result.error };
    }
    this.audit(command, result.ok, `request=${command.requestId}`);
    if (!result.ok) return { success: false, error: result.error };
    return { success: true, message: approve ? "Approved" : "Rejected", data: { label: result.label } };
  }

  /** Prompt an Agents-window chat (or a new one); the reply is detected from its transcript. */
  private async handleChatPrompt(command: CommandMessage, text: string): Promise<CommandResult> {
    const chat = this.requireChat();
    const agents = this.requireAgents();
    const isNew = command.newChat === true;
    const sub = { clientId: command.clientId as string, targetDeviceId: command.senderDeviceId };
    let watching = false;
    // The new chat's row appears once Cursor accepts the first prompt; its ID is reported so the client can follow it live.
    const sent = await agents.prompt(
      isNew ? { newChat: true } : { chatId: command.chatId as string, group: typeof command.group === "string" ? command.group : "" },
      text,
      (previousChatId) => {
        if (!command.clientId) return;
        chat.watcher.awaitReply(sub, isNew ? null : (command.chatId as string), command.id, previousChatId);
        watching = true;
      }
    );
    this.audit(command, sent.ok, isNew ? "new-chat" : "");
    if (!sent.ok) {
      if (watching) chat.watcher.forgetReply(sub, command.id);
      return { success: false, error: sent.error };
    }
    return { success: true, message: "Prompt sent to Cursor", data: { chatId: sent.chatId } };
  }
}
