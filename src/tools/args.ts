// Reading a tool's arguments: the checks every handler repeats, and the note about arguments a tool does not declare.

import { normalizeFlag } from "../utils/mail-security.js";
import { TOOLS } from "./definitions.js";
import { type EmailAction, type EmailAttachmentInput } from "../types/index.js";
import { normalizeAttachmentBase64 } from "../utils/attachment-files.js";
import { logger } from "../utils/logger.js";
import { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { InvalidArgumentError, normalizeBoolean } from "../utils/helpers.js";
import { type BodyEdit } from "../services/draft-store-service.js";
// Validates update_draft's `bodyEdits` argument into BodyEdit[] (shape only; whether each
// find text is present/unambiguous is decided against the stored body by applyBodyEdits).
export function parseBodyEdits(value: unknown): BodyEdit[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new McpError(ErrorCode.InvalidParams, "bodyEdits must be a non-empty array of {find, replace, all?} objects.");
  }
  return value.map((entry, index) => {
    const edit = asObject(entry);
    if (typeof edit.find !== "string" || edit.find.length === 0) {
      throw new McpError(ErrorCode.InvalidParams, `bodyEdits[${index}].find must be a non-empty string.`);
    }
    if (typeof edit.replace !== "string") {
      throw new McpError(ErrorCode.InvalidParams, `bodyEdits[${index}].replace must be a string (use "" to delete the text).`);
    }
    return { find: edit.find, replace: edit.replace, ...(edit.all === true ? { all: true } : {}) };
  });
}

type ArgumentSchema = { type?: string | string[]; oneOf?: unknown[]; items?: { type?: string } };

// Where a text stands for a list: split as parseStringListArg splits it (the arguments declared "a list, or a text", and
// search's `queries`), or passed to the handler as given (events `types`, contact tags, and `aliases`, which contacts judges
// itself). Anywhere else a text for a list is refused.
const TEXT_AS_GIVEN = new Set(["types", "addTags", "removeTags", "aliases"]);
// Tools whose to/cc/bcc the handlers also take as a list of addresses (optionalAddressList).
const ADDRESS_LIST_TOOLS = new Set(["send_email", "reply_to_email", "reply_all_email", "forward_email", "create_draft", "update_draft", "create_reply_draft", "create_forward_draft", "create_thread_reply_draft"]);
const NUMBER_TEXT = /^\s*-?\d+(\.\d+)?\s*$/;

function parseValue(name: string, key: string, value: unknown, schema: ArgumentSchema): unknown {
  const wrong = (expected: string) => new InvalidArgumentError(`${key} must be ${expected}.`);
  const texts = (list: unknown[]) => list.every((entry) => typeof entry === "string");
  // `oneOf` here is always "a list of texts, or one text".
  if (schema.oneOf) {
    if (!(typeof value === "string" || (Array.isArray(value) && texts(value)))) throw wrong("a string or a list of strings");
    return typeof value === "string" && key === "emailIds" ? parseListValues(value) : value;
  }
  switch (Array.isArray(schema.type) ? schema.type[0] : schema.type) {
    case "boolean":
      try {
        return normalizeBoolean(value, false);
      } catch (error) {
        throw new InvalidArgumentError(`${key}: ${(error as Error).message}`);
      }
    case "number":
    case "integer":
      if (typeof value === "number" && Number.isFinite(value)) return value;
      if (typeof value === "string" && NUMBER_TEXT.test(value)) return Number(value);
      throw new InvalidArgumentError(`${key}: Expected a number but got ${JSON.stringify(value)}.`);
    case "string":
      if (typeof value === "string") return value;
      if (ADDRESS_LIST_TOOLS.has(name) && ["to", "cc", "bcc"].includes(key) && Array.isArray(value) && texts(value)) {
        return value.map((entry: string) => entry.trim()).filter(Boolean).join(",");
      }
      throw wrong("a string");
    case "object":
      if (typeof value === "object" && !Array.isArray(value)) return value;
      throw wrong("an object");
    case "array": {
      if (typeof value === "string" && key === "queries") return parseListValues(value);
      if (typeof value === "string" && TEXT_AS_GIVEN.has(key)) return value;
      if (!Array.isArray(value)) throw wrong(schema.items?.type === "integer" ? "an array of item numbers" : "an array");
      if (schema.items?.type === "string" && !texts(value)) throw wrong("a list of strings");
      if (schema.items?.type === "integer") {
        if (!value.every((entry) => Number.isInteger(typeof entry === "string" && NUMBER_TEXT.test(entry) ? Number(entry) : entry))) throw wrong("an array of item numbers");
        return value.map(Number);
      }
      return value;
    }
    default:
      return value;
  }
}

/**
 * The call's arguments as the tool declares them, read once before anything looks at them: the approval question, the gates
 * and the handler all see these same values. Undeclared arguments are dropped, a value of the wrong type is refused, and the
 * spellings the handlers accept on purpose ("false" for a boolean, "5" for a number, a comma-separated id list) are read here.
 */
export function parseToolArguments(name: string, args: Record<string, unknown>): Record<string, unknown> {
  const properties = (TOOLS.find((tool) => tool.name === name)?.inputSchema as { properties?: Record<string, ArgumentSchema> } | undefined)?.properties;
  if (!properties) return args;
  const parsed: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    // Not left to the "ignored" note: a send that silently went out without the links could not be taken back.
    if (key === "driveLinks" && !Object.hasOwn(properties, key) && value !== undefined && value !== null) {
      throw new InvalidArgumentError(`${name} does not take driveLinks. Make a draft with them, let the user review it, then send that draft.`);
    }
    if (!Object.hasOwn(properties, key) || value === undefined) continue;
    const schema = properties[key];
    // On update_draft, to/cc/bcc: null clears the field, so it is not "nothing given" there.
    const clears = name === "update_draft" && ["to", "cc", "bcc"].includes(key);
    if (value === null && !clears && !(Array.isArray(schema.type) && schema.type.includes("null"))) continue;
    // "Nothing given" for a switch or a number, as the handlers read it.
    // expectedCount is a safety check and stays strict: the handler refuses anything but a number.
    if (key === "expectedCount") { parsed[key] = value; continue; }
    if (value === "" && (schema.type === "boolean" || schema.type === "number" || schema.type === "integer")) continue;
    parsed[key] = value === null ? value : parseValue(name, key, value, schema);
    // Before any gate looks: "\\deleted " is the same flag to the server as "\\Deleted".
    if ((key === "flagsToAdd" || key === "flagsToRemove") && Array.isArray(parsed[key])) parsed[key] = (parsed[key] as unknown[]).map(normalizeFlag);
  }
  return parsed;
}

// Arguments a tool does not declare are ignored (clients send extra fields, and refusing them would break
// those clients), but silently: `folder` on get_threads did nothing for a long time and nobody was told. The
// result now carries a note naming them, so the caller (usually a model) learns the argument had no effect.
export function ignoredArguments(toolName: string, args: unknown): string[] {
  const tool = TOOLS.find((candidate) => candidate.name === toolName);
  if (!tool || !args || typeof args !== "object" || Array.isArray(args)) {
    return [];
  }
  const declared = new Set(Object.keys((tool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {}));
  return Object.keys(args).filter((key) => !declared.has(key));
}

export function withIgnoredArgumentsNote<R extends { params: { name: string; arguments?: unknown } }, T extends { content: unknown[] }>(
  handler: (request: R) => Promise<T>,
): (request: R) => Promise<T> {
  return async (request) => {
    const result = await handler(request);
    const ignored = ignoredArguments(request.params.name, request.params.arguments);
    if (ignored.length === 0) {
      return result;
    }
    // The names come from the caller; keep the note short however many or however long they are.
    const shown = ignored.slice(0, 10).map((key) => `"${key.length > 64 ? `${key.slice(0, 64)}...` : key}"`);
    if (ignored.length > shown.length) shown.push(`and ${ignored.length - shown.length} more`);
    logger.warn("Tool call had arguments the tool does not accept", "MCPServer", { name: request.params.name, ignored: shown });
    const tool = TOOLS.find((candidate) => candidate.name === request.params.name);
    const accepted = Object.keys((tool?.inputSchema as { properties?: Record<string, unknown> } | undefined)?.properties ?? {});
    const note = `Note: ${request.params.name} does not accept ${shown.join(", ")}; ignored. ` +
      (accepted.length > 0 ? `It accepts: ${accepted.join(", ")}.` : "It takes no arguments.");
    return { ...result, content: [...result.content, { type: "text", text: note }] };
  };
}

export function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
}

export function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || !value.trim()) {
    throw new McpError(ErrorCode.InvalidParams, `${key} must be a non-empty string.`);
  }
  return value.trim();
}

export function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

// An address argument as the string parseEmails reads: a "a@x, b@y" string, or an array of addresses (which clients send
// naturally and which used to be dropped, ending in a misleading "Invalid to email address(es)").
export function optionalAddressList(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (Array.isArray(value)) {
    const joined = value.filter((entry): entry is string => typeof entry === "string").map((entry) => entry.trim()).filter(Boolean).join(",");
    return joined || undefined;
  }
  return optionalString(args, key);
}

export function requireAddressList(args: Record<string, unknown>, key: string): string {
  const value = optionalAddressList(args, key);
  if (!value) throw new McpError(ErrorCode.InvalidParams, `${key} must be an address, or a list of addresses.`);
  return value;
}

// Found live (external review): update_draft's body:'' and replyTo:'' both
// returned success but left the old values in place — optionalString collapses
// an explicitly-empty string to undefined the same as an omitted field
// entirely, and DraftStoreService.updateDraft's patch treats undefined as
// "don't touch this field" (`patch.body ?? existing.body`). So there was no
// way to actually clear either field once set — only used for update_draft's
// body/replyTo, which are the two fields the review confirmed this breaks
// (cc/bcc/attachments already have their own clear path via
// `args.x === undefined ? undefined : ...`, checked separately). Not applied
// to optionalString itself, since most of its many other callers legitimately
// want "" treated the same as "not provided".
export function optionalClearableString(args: Record<string, unknown>, key: string): string | undefined {
  if (!(key in args) || args[key] === undefined) {
    return undefined;
  }
  return typeof args[key] === "string" ? (args[key] as string).trim() : undefined;
}

export function parseFieldsArg(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    return value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
  }
  if (typeof value === "string" && value.trim()) {
    return value.split(",").map((entry) => entry.trim()).filter(Boolean);
  }
  return undefined;
}

export function parseListValues(value?: string): string[] {
  if (!value) {
    return [];
  }

  return value
    .split(/[;,]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function parseStringListArg(args: Record<string, unknown>, key: string): string[] {
  const value = args[key];
  if (Array.isArray(value)) {
    return value
      .map((entry) => (typeof entry === "string" ? entry.trim() : ""))
      .filter(Boolean);
  }

  if (typeof value === "string") {
    return parseListValues(value);
  }

  throw new McpError(ErrorCode.InvalidParams, `${key} must be a non-empty string or string array.`);
}

export function requireEmailAction(args: Record<string, unknown>, key = "action"): EmailAction {
  const value = requireString(args, key);
  switch (value) {
    case "mark_read":
    case "mark_unread":
    case "star":
    case "unstar":
    case "archive":
    case "trash":
    case "restore":
    case "move":
    case "delete":
      return value;
    default:
      throw new McpError(ErrorCode.InvalidParams, `${key} must be a supported email action.`);
  }
}

export function optionalAttachmentList(value: unknown): EmailAttachmentInput[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new McpError(ErrorCode.InvalidParams, "attachments must be an array.");
  }

  return value.map((item, index) => {
    const attachment = asObject(item);
    const filename = requireString(attachment, "filename");
    const content = normalizeAttachmentBase64(requireString(attachment, "content"));
    const contentType = optionalString(attachment, "contentType");
    const cid = optionalString(attachment, "cid");
    const contentDisposition = optionalString(attachment, "contentDisposition");

    if (!filename || !content) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `attachments[${index}] must contain filename and content.`,
      );
    }

    return {
      filename,
      content,
      contentType,
      cid,
      contentDisposition,
    };
  });
}
