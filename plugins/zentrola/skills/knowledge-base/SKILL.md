---
name: knowledge-base
description: Search the Zentrola knowledge bases the active Access Key can access and answer from the retrieved content with source citations. Use when the user asks about internal documents, policies, product manuals, or anything stored in a Zentrola knowledge base, or asks which knowledge bases are available.
---

# Search Zentrola knowledge bases

Use the Zentrola MCP tools `list_knowledge_bases`, `list_knowledge_categories`, and `search_knowledge_base`. Access comes from the knowledge bases an administrator granted to the enabled groups of the Key owner (a member or an application); the tools only return what this Key can access.

## Choose the knowledge base

1. Call `list_knowledge_bases` first, unless a knowledge base ID was already returned by it in this conversation.
2. Pick the knowledge base whose name and description match the question. If several plausibly match, search the most likely one first and the others only if its results do not answer the question; if none clearly matches, ask the user which to use.
3. If the list is empty, tell the user that no knowledge base is available to this Key and that an administrator must grant one to one of their groups. Do not guess or invent IDs.

Use only IDs returned by the tools in this conversation, or IDs the user stated explicitly. Never derive an ID from a name.

## Search

- Pass the user's question, or a focused rewrite of it, as `query` (at most 2000 UTF-8 bytes). For a broad question, run a few targeted searches rather than one long query.
- Pass `categoryId` only when the user names a category or the question clearly belongs to one: call `list_knowledge_categories` and use an ID from its result. A category includes all its subcategories.
- Keep the default `topK` of 5; raise it (up to 20) only when the answer needs many passages. Each search embeds the query and may rerank, which counts toward the Key owner's monthly token quota, so do not repeat identical searches.

## Answer

- Answer from the returned chunks, in the user's language. Cite each fact with its source title, plus the heading path or PDF page range when present, for example "(考勤制度 · 请假 > 年假, p. 2-3)".
- If the results do not contain the answer, say so plainly and do not fill the gap from general knowledge as if it came from the knowledge base. You may add general knowledge only when clearly labeled as such.
- If the tool notes that only keyword or only vector search was used, or that the knowledge base is being reprocessed, mention that the results may be incomplete.

## Errors

- HTTP 404: the knowledge base or category does not exist, is disabled, or the Key has no access. Re-run `list_knowledge_bases` and explain; do not retry with guessed IDs.
- HTTP 429 `BUDGET_EXCEEDED`: the monthly token quota of the Key owner or of a group granting the knowledge base is used up. Tell the user to ask an administrator to add quota; do not retry.
- `KNOWLEDGE_SEARCH_UNAVAILABLE` or a timeout: the service is temporarily unavailable; suggest trying again later.

Never expose or request the Access Key.
