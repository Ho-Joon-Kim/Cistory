import type { NextRequest } from "next/server";
import { handleEinkRequest } from "@/modules/eink/handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = (request: NextRequest) => handleEinkRequest(request, "month");
