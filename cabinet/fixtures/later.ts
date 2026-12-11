import { createServer, type Socket } from "node:net";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { openCatalog, scanCatalog, createHandler } from "../catalog";

// Synthetic public examples only. The fixture never connects to the owner's Later.
export async function laterFixture() {
  const base = realpathSync(mkdtempSync("/tmp/cabinet-later-"));
  const root = join(base, "Later"),
    repo = join(base, "repo"),
    home = join(base, "home");
  for (const dir of [root, repo, home]) mkdirSync(dir);
  const skill = join(
    repo,
    "STOWED/agents/.agents/skills/fixture-skill/SKILL.md",
  );
  mkdirSync(join(skill, ".."), { recursive: true });
  writeFileSync(
    skill,
    "---\nname: fixture-skill\ndescription: A synthetic local skill for import verification.\n---\n# Local instructions\n",
  );
  const dbPath = join(base, "catalog.sqlite3"),
    db = openCatalog(dbPath);
  const library = join(repo, "STOWED/agents");
  scanCatalog(db, library, home);
  const requests: Record<string, any>[] = [];
  const state = {
    account: "fixture-account",
    replyAccount: "",
    mode: "normal",
    categories: [
      { id: "skills", name: "Agent skills to consider" },
      { id: "child", name: "Child category", parentID: "skills" },
      { id: "other", name: "Other reading" },
    ],
    assignments: [
      { url: "https://example.com/skills", categoryID: "skills" },
      { url: "https://example.com/another-skill", categoryID: "skills" },
      { url: "https://example.com/unrelated", categoryID: "other" },
      { url: "https://example.com/child-only", categoryID: "child" },
      { url: "local-text-secret", categoryID: "skills" },
    ],
    items: [
      {
        url: "https://example.com/skills",
        title: "A useful agent skill",
        occurrenceID: "first",
        latestDate: 812332800,
        state: "read",
        sourceMessageID: "PRIVATE-RECEIPT",
        notes: "PRIVATE-NOTES",
      },
      {
        url: "https://example.com/skills",
        title: "A useful agent skill",
        occurrenceID: "resend",
        latestDate: 812419200,
        state: "unread",
        sourceMessageID: "PRIVATE-RECEIPT",
      },
      {
        url: "https://example.com/another-skill",
        title: "Another skill to investigate",
        occurrenceID: "second",
        latestDate: 812332900,
        state: "dismissed",
      },
      {
        url: "https://example.com/unrelated",
        title: "UNRELATED-PRIVATE-TITLE",
        occurrenceID: "unrelated",
        latestDate: 812332800,
        state: "unread",
      },
      {
        url: "https://example.com/child-only",
        title: "CHILD-PRIVATE-TITLE",
        occurrenceID: "child",
        latestDate: 812332800,
        state: "unread",
      },
      {
        url: "local-text-secret",
        textBody: "PRIVATE-TEXT",
        occurrenceID: "text",
        latestDate: 812332800,
        state: "unread",
      },
    ] as Record<string, any>[],
  };
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let body = "";
    socket.on("data", (chunk) => {
      body += chunk;
      if (!body.includes("\n")) return;
      const request = JSON.parse(body.split("\n")[0]);
      requests.push(request);
      if (state.mode === "silent") return;
      if (state.mode === "malformed") return socket.end("not JSON\n");
      if (state.mode === "truncated") return socket.end('{"accountID":');
      const result =
        request.command === "identity"
          ? { accountID: state.account }
          : request.command === "occurrences" &&
              request.expectedAccountID === state.account
            ? {
                accountID: state.replyAccount || state.account,
                categories: state.categories,
                assignments: state.assignments,
                items: state.items,
              }
            : { error: "Unsupported fixture command" };
      socket.end(JSON.stringify(result) + "\n");
    });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(join(root, "library.sock"), resolve);
    });
  } catch (error) {
    db.close();
    rmSync(base, { recursive: true, force: true });
    throw error;
  }
  chmodSync(join(root, "library.sock"), 0o600);
  const handler = createHandler(db, library, home, "", undefined, true);
  return {
    base,
    root,
    repo,
    home,
    skill,
    db,
    dbPath,
    state,
    requests,
    handler,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
      rmSync(base, { recursive: true, force: true });
    },
  };
}
