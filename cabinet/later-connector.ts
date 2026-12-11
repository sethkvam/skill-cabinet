import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { createConnection } from "node:net";

const MAX_REPLY = 8 * 1024 * 1024;
type ObjectValue = Record<string, unknown>;
export type LaterCategory = { id: string; name: string };
export type LaterLink = {
  url: string;
  title: string;
  occurrence_id: string;
  saved_at: string;
  reading_state: string;
};
export type LaterSnapshot = {
  root: string;
  account_id: string;
  categories: LaterCategory[];
  links: LaterLink[];
};

export function object(value: unknown): ObjectValue {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Later returned an invalid reply. Update Later and retry.");
  return value as ObjectValue;
}

export function field(value: unknown, name: string, max = 4096): string {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    throw new Error(`Provide ${name}.`);
  return value;
}

export function webURL(value: unknown): string {
  const raw = field(value, "a web URL", 8192);
  const url = new URL(raw);
  if (!/^https?:$/.test(url.protocol) || url.username || url.password)
    throw new Error("Use an HTTP or HTTPS link without credentials.");
  return raw; // Later identities use the exact URL, not URL serialization.
}

export function laterOrigin(value: unknown): string {
  const url = new URL(webURL(value));
  if (url.pathname !== "/" || url.search || url.hash)
    throw new Error("Use Later's base address without a path or query.");
  if (!(
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
    (url.protocol === "https:" && url.hostname.endsWith(".ts.net"))
  ))
    throw new Error(
      "Use Later's local address or private Tailscale HTTPS address.",
    );
  return url.origin;
}

export function collectorRoot(value: unknown): string {
  const path = field(value, "an absolute Later library folder");
  if (!isAbsolute(path))
    throw new Error("Use an absolute Later library folder.");
  try {
    const root = realpathSync(path);
    const socket = lstatSync(join(root, "library.sock"));
    if (
      !socket.isSocket() ||
      socket.uid !== process.getuid?.() ||
      socket.mode & 0o077
    )
      throw new Error();
    return root;
  } catch {
    throw new Error(
      "Later's private collector is unavailable in this folder. Open Later on the Mac and check the library folder.",
    );
  }
}

// This adapter exposes only the collector's two read commands. No browser input
// can choose a command, open a database, fetch a URL, or invoke an installer.
export async function collectorCall(
  root: string,
  command: "identity" | "occurrences",
  account?: string,
  limits = { bytes: MAX_REPLY, timeout: 15000 },
): Promise<ObjectValue> {
  const canonical = collectorRoot(root);
  return new Promise((resolve, reject) => {
    const socket = createConnection({ path: join(canonical, "library.sock") });
    const chunks: Buffer[] = [];
    let length = 0,
      settled = false;
    const finish = (error?: Error, result?: ObjectValue) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(result!);
    };
    // A wall-clock deadline also bounds peers that keep sending partial bytes.
    const timer = setTimeout(
      () => finish(new Error("Later took too long to respond. Try again.")),
      limits.timeout,
    );
    socket.on("connect", () => {
      socket.write(
        JSON.stringify({
          command,
          requestID: crypto.randomUUID(),
          ...(account ? { expectedAccountID: account } : {}),
        }) + "\n",
      );
    });
    socket.on("data", (chunk: Buffer) => {
      length += chunk.length;
      if (length > limits.bytes)
        return finish(
          new Error(
            "Later's reply is too large to import. A filtered export is required.",
          ),
        );
      chunks.push(chunk);
      if (!chunk.includes(10)) return;
      try {
        const body = Buffer.concat(chunks);
        const result = object(
          JSON.parse(body.subarray(0, body.indexOf(10)).toString("utf8")),
        );
        // Error text from a peer may contain private values. Keep it out of logs/UI.
        if (result.error) throw new Error();
        finish(undefined, result);
      } catch {
        finish(
          new Error(
            "Later could not provide this library. Check the account and update Later if needed.",
          ),
        );
      }
    });
    socket.on("error", () =>
      finish(
        new Error(
          "Could not reach Later's collector. Open Later on the Mac and retry.",
        ),
      ),
    );
    socket.on("close", () =>
      finish(
        new Error("Later closed the connection before completing its reply."),
      ),
    );
  });
}

export async function readLater(
  rootValue: unknown,
  expectedAccount?: string,
  categoryID?: string,
): Promise<LaterSnapshot> {
  const root = collectorRoot(rootValue);
  const identity = await collectorCall(root, "identity");
  const account = field(identity.accountID, "a Later account identity", 512);
  if (expectedAccount && account !== expectedAccount)
    throw new Error(
      "Later's account changed. Reconnect the intended library before importing.",
    );
  const reply = await collectorCall(root, "occurrences", account);
  if (reply.accountID !== account)
    throw new Error(
      "Later's account changed while loading. Retry with the intended library.",
    );
  if (
    !Array.isArray(reply.categories) ||
    !Array.isArray(reply.assignments) ||
    !Array.isArray(reply.items)
  )
    throw new Error(
      "This Later collector does not support link imports. Update Later and retry.",
    );
  const categories = reply.categories.map((value) => {
    const category = object(value);
    return {
      id: field(category.id, "a category identity", 512),
      name: field(category.name, "a category name", 512),
    };
  });
  if (categoryID && !categories.some((c) => c.id === categoryID))
    throw new Error(
      "This Later category no longer exists. Choose another category.",
    );
  const urls = new Set<string>();
  if (categoryID)
    for (const value of reply.assignments) {
      const assignment = object(value);
      if (
        assignment.categoryID === categoryID &&
        typeof assignment.url === "string"
      )
        urls.add(assignment.url);
    }
  const links = new Map<string, LaterLink>();
  for (const value of reply.items) {
    const item = object(value);
    if (
      typeof item.url !== "string" ||
      !urls.has(item.url) ||
      item.textBody != null
    )
      continue;
    // Swift JSONEncoder's default Date representation is seconds since 2001.
    if (
      typeof item.latestDate !== "number" ||
      !Number.isFinite(item.latestDate)
    )
      throw new Error(
        "Later returned an unsupported saved date. Update Later and retry.",
      );
    if (!["unread", "read", "dismissed"].includes(String(item.state)))
      throw new Error("Later returned an unsupported reading state.");
    const saved = new Date((item.latestDate + 978307200) * 1000);
    if (!Number.isFinite(saved.getTime()))
      throw new Error("Later returned an invalid saved date.");
    const link = {
      url: webURL(item.url),
      title:
        typeof item.summaryTitle === "string" && item.summaryTitle.trim()
          ? item.summaryTitle.slice(0, 2048)
          : typeof item.title === "string" && item.title.trim()
            ? item.title.slice(0, 2048)
            : item.url,
      occurrence_id: field(item.occurrenceID, "an occurrence identity", 512),
      saved_at: saved.toISOString(),
      reading_state: String(item.state),
    };
    const prior = links.get(link.url);
    if (
      !prior ||
      link.saved_at > prior.saved_at ||
      (link.saved_at === prior.saved_at &&
        link.occurrence_id > prior.occurrence_id)
    )
      links.set(link.url, link);
  }
  if (links.size > 1000)
    throw new Error(
      "This category contains more than 1,000 links. Choose a smaller category.",
    );
  return {
    root,
    account_id: account,
    categories,
    links: [...links.values()].sort(
      (a, b) =>
        b.saved_at.localeCompare(a.saved_at) || a.url.localeCompare(b.url),
    ),
  };
}
