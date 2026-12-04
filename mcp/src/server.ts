import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { ToolError } from './errors';
import { ShapeError } from './shapes';
import { MAX_ITEMS_PER_CALL, MAX_NAME, MAX_TEXT, ShoppingService } from './service';

export type ServiceOrProblem = ShoppingService | { problem: string };

type Result = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

export function ok(value: unknown): Result {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

export function fail(e: unknown): Result {
  if (e instanceof ShapeError) e = new ToolError('invalid_input', e.message);
  const body = e instanceof ToolError
    ? { error: e.code, message: e.message, ...(e.details !== undefined ? { details: e.details } : {}) }
    : { error: 'firebase_error', message: (e as Error)?.message ? String((e as Error).message).slice(0, 200) : 'unexpected error' };
  return { content: [{ type: 'text', text: JSON.stringify(body, null, 2) }], isError: true };
}

const listRef = z.string().min(1).max(200).describe('List id, or its exact name (case-insensitive)');

const itemSchema = z.object({
  name: z.string().describe('Item name as it should appear in the app, e.g. "Tesco Carrots 1kg"'),
  quantity: z.union([z.number(), z.string()]).nullable().optional().describe('How many packs or pieces: a whole number 1-99 (default 1)'),
  unit: z.string().nullable().optional().describe('Pack size like "500g" or "1L"; other units are added to the name'),
  note: z.string().nullable().optional().describe('Short note, shown in brackets after the name'),
  category: z.string().nullable().optional().describe('One of the app categories (e.g. Meat, Fish, Vegetables, Fruit, Dairy, Frozen, Bakery, Tins & Packets, Cooking & Condiments), or omit'),
  price: z.number().nullable().optional().describe('Price per pack in pounds'),
});

/** Registers the six tools. `get` is called per tool call so a bad config reports itself on every call. */
export function buildServer(get: () => ServiceOrProblem): McpServer {
  const server = new McpServer({ name: 'shopping-list', version: '0.1.0' });

  const run = (fn: (s: ShoppingService) => Promise<unknown>) => async (): Promise<Result> => {
    try {
      const s = get();
      if (!(s instanceof ShoppingService)) throw new ToolError('not_signed_in', s.problem);
      return ok(await fn(s));
    } catch (e) {
      return fail(e);
    }
  };

  server.registerTool('list_lists', {
    title: 'List shopping lists',
    description: "The family's shopping lists (newest first) with item counts. Deleted lists are never shown.",
    inputSchema: { include_archived: z.boolean().optional(), include_completed: z.boolean().optional() },
    annotations: { readOnlyHint: true },
  }, (args) => run((s) => s.listLists(args))());

  server.registerTool('get_list', {
    title: 'Get a list with its items',
    description: 'One list and its items in app order.',
    inputSchema: { list: listRef },
    annotations: { readOnlyHint: true },
  }, (args) => run((s) => s.getList(args.list))());

  server.registerTool('create_list', {
    title: 'Create a shopping list',
    description: "Create a new active list in the family group. Refused if an active list already has that name.",
    inputSchema: { name: z.string().min(1).max(MAX_NAME) },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  }, (args) => run((s) => s.createList(args.name))());

  server.registerTool('add_items', {
    title: 'Add items to a list',
    description: `Add up to ${MAX_ITEMS_PER_CALL} items to an active list. Items whose name already exists unchecked in the list are skipped, so a retry does not double them.`,
    inputSchema: { list: listRef, items: z.array(itemSchema).min(1).max(MAX_ITEMS_PER_CALL) },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  }, (args) => run((s) => s.addItems(args.list, args.items))());

  server.registerTool('add_shopping_text', {
    title: 'Add items from a pasted shopping list',
    description: 'Parse lines like "[ ] 2 x Tesco Leeks Loose  £1.38" (section headings such as MEAT set the category) and add them like add_items.',
    inputSchema: { list: listRef, text: z.string().min(1).max(MAX_TEXT) },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  }, (args) => run((s) => s.addShoppingText(args.list, args.text))());

  server.registerTool('delete_list', {
    title: 'Delete a list made by Claude',
    description: 'Delete a list, the same way the app does. Only lists this Claude account created can be deleted.',
    inputSchema: { list: listRef },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  }, (args) => run((s) => s.deleteList(args.list))());

  return server;
}
