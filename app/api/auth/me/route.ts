import { NextResponse, connection } from "next/server";
import { currentUser } from "@/lib/auth";
import { tursoConfigured } from "@/lib/turso";

export async function GET(request: Request) {
  await connection();
  if (!tursoConfigured()) return NextResponse.json({ email: null, configured: false });
  try {
    const user = await currentUser(request);
    return NextResponse.json({ email: user?.email ?? null, configured: true });
  } catch (error) {
    console.error("Auth check failed:", error);
    // Signal a failed check instead of "signed out"; the client keeps its last
    // known auth state rather than flipping a signed-in user to signed-out.
    return NextResponse.json({ error: "Auth check failed." }, { status: 500 });
  }
}
