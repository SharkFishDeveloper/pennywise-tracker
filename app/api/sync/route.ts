import { gunzipSync, gzipSync } from "node:zlib";
import { NextResponse, connection } from "next/server";
import { currentUser } from "@/lib/auth";
import { query, tursoConfigured } from "@/lib/turso";

const COMPRESSED_LIMIT = 4_000_000;
const PLAIN_LIMIT = 25_000_000;

async function requireUser(request: Request) {
  if (!tursoConfigured()) return null;
  try {
    return await currentUser(request);
  } catch (error) {
    console.error("Session lookup failed:", error);
    return null;
  }
}

function wantsGzip(request: Request) {
  return request.headers.get("x-sync-gzip") === "1";
}

function snapshotResponse(payload: unknown, updatedAt: number, gzip: boolean) {
  if (!gzip || payload === null) return { payload, updatedAt };
  const json = JSON.stringify(payload);
  return {
    compressed: gzipSync(Buffer.from(json, "utf8")).toString("base64"),
    updatedAt,
  };
}

function parseSnapshot(json: string) {
  const value = JSON.parse(json) as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid snapshot");
  }
  return value;
}

export async function GET(request: Request) {
  await connection();
  const user = await requireUser(request);
  if (!user) return NextResponse.json({ error: "Not signed in." }, { status: 401 });
  const gzip = wantsGzip(request);
  const since = Number(new URL(request.url).searchParams.get("since")) || 0;

  try {
    const rows = await query(
      "SELECT payload, updated_at FROM snapshots WHERE user_id = ?",
      [user.id],
    );
    const row = rows[0];
    if (!row) return NextResponse.json(snapshotResponse(null, 0, gzip));
    const updatedAt = Number(row.updated_at) || 0;
    // The caller already has this version, so skip sending the payload.
    if (updatedAt <= since) {
      return NextResponse.json({ unchanged: true, updatedAt });
    }
    return NextResponse.json(
      snapshotResponse(parseSnapshot(String(row.payload)), updatedAt, gzip),
    );
  } catch (error) {
    console.error("Sync read failed:", error);
    return NextResponse.json({ error: "Could not load the cloud snapshot." }, { status: 500 });
  }
}

export async function PUT(request: Request) {
  const user = await requireUser(request);
  if (!user) return NextResponse.json({ error: "Not signed in." }, { status: 401 });

  const body = (await request.json().catch(() => ({}))) as {
    payload?: unknown;
    compressed?: string;
    baseVersion?: unknown;
    force?: unknown;
  };

  let source: unknown = body.payload;
  if (typeof body.compressed === "string") {
    if (body.compressed.length > COMPRESSED_LIMIT) {
      return NextResponse.json({ error: "Snapshot is too large." }, { status: 413 });
    }
    try {
      source = parseSnapshot(gunzipSync(Buffer.from(body.compressed, "base64")).toString("utf8"));
    } catch {
      return NextResponse.json({ error: "Invalid compressed snapshot." }, { status: 400 });
    }
  }
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    return NextResponse.json({ error: "Invalid snapshot." }, { status: 400 });
  }

  const baseVersion = typeof body.baseVersion === "number" && Number.isFinite(body.baseVersion)
    ? body.baseVersion
    : 0;
  // The server owns the version so devices with skewed clocks never reject a
  // newer edit. MAX(...) guarantees the version always moves forward.
  const updatedAt = Date.now();
  const payload = JSON.stringify(source);
  if (payload.length > PLAIN_LIMIT) {
    return NextResponse.json({ error: "Snapshot is too large." }, { status: 413 });
  }

  // Clients upgrading from the old protocol have no reliable base version yet,
  // so they may ask to force their local snapshot in rather than lose it. This
  // still skips no-op writes via the payload comparison.
  const force = body.force === true;

  try {
    // Single round-trip fast path: only write when the client is updating the
    // version it last saw and the payload actually changed.
    const written = force
      ? await query(
          `INSERT INTO snapshots (user_id, payload, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(user_id) DO UPDATE SET
             payload = excluded.payload,
             updated_at = MAX(excluded.updated_at, snapshots.updated_at + 1)
           WHERE snapshots.payload IS NOT excluded.payload
           RETURNING updated_at`,
          [user.id, payload, updatedAt],
        )
      : await query(
          `INSERT INTO snapshots (user_id, payload, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(user_id) DO UPDATE SET
             payload = excluded.payload,
             updated_at = MAX(excluded.updated_at, snapshots.updated_at + 1)
           WHERE snapshots.updated_at = ?
             AND snapshots.payload IS NOT excluded.payload
           RETURNING updated_at`,
          [user.id, payload, updatedAt, baseVersion],
        );
    if (written.length) {
      return NextResponse.json({
        ok: true,
        updatedAt: Number(written[0].updated_at) || updatedAt,
      });
    }

    // Nothing was written: either the data is identical or the client is
    // stale. Look up the current row to tell the two apart.
    const rows = await query(
      "SELECT payload, updated_at FROM snapshots WHERE user_id = ?",
      [user.id],
    );
    const current = rows[0];
    if (!current) {
      const inserted = await query(
        `INSERT INTO snapshots (user_id, payload, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at
         RETURNING updated_at`,
        [user.id, payload, updatedAt],
      );
      return NextResponse.json({
        ok: true,
        updatedAt: Number(inserted[0]?.updated_at) || updatedAt,
      });
    }
    const currentAt = Number(current.updated_at) || 0;
    if (String(current.payload) === payload) {
      return NextResponse.json({ ok: true, updatedAt: currentAt });
    }
    return NextResponse.json({
      ok: false,
      ...snapshotResponse(parseSnapshot(String(current.payload)), currentAt, wantsGzip(request)),
    });
  } catch (error) {
    console.error("Sync write failed:", error);
    return NextResponse.json({ error: "Could not save the cloud snapshot." }, { status: 500 });
  }
}
