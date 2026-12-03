import { db } from "@/lib/db";
import { registerExtensions } from "@/extensions";
import { vlotApi } from "@/extensions/vlot/api";

// De koppeling met Vlot Beheer (extensions/vlot/api.ts). Alleen met VLOT_ADMIN_TOKEN.
export const dynamic = "force-dynamic";

registerExtensions();

const handle = (req: Request) => vlotApi(db, req);
export { handle as GET, handle as PUT, handle as POST, handle as DELETE };
