import { NextResponse, type NextRequest } from "next/server";
import { PATH_HEADER } from "./lib/auth-guard";

/** Tells the root layout which page is rendering; the session check itself stays there. */
export function middleware(request: NextRequest) {
  const headers = new Headers(request.headers);
  headers.set(PATH_HEADER, request.nextUrl.pathname);
  return NextResponse.next({ request: { headers } });
}

export const config = {
  matcher: ["/((?!api/|_next/|art/|locale$).*)"],
};
