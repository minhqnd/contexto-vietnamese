import { NextRequest, NextResponse } from "next/server";

export function middleware(request: NextRequest) {
    if (request.nextUrl.pathname.startsWith("/data/contexto")) {
        return new NextResponse("Not Found", { status: 404 });
    }
    return NextResponse.next();
}

export const config = {
    matcher: ["/data/contexto/:path*"],
};
