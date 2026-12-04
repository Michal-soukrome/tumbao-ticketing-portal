import { apiError } from "./http.ts";
import { serviceClient } from "./supabase.ts";

type StaffRole = "ADMIN" | "SCANNER";

// Resolves the caller from the Supabase Auth JWT and checks admin_users.
// Returns the staff user id, or an error Response to return as-is.
export async function requireStaff(
  request: Request,
  allowed: StaffRole[],
): Promise<{ userId: string } | { response: Response }> {
  const jwt = request.headers.get("Authorization")?.replace(/^Bearer\s+/i, "");
  const unauthorized = {
    response: apiError("UNAUTHORIZED", "Staff sign-in is required.", 401),
  };
  if (!jwt) return unauthorized;

  const client = serviceClient();
  const { data: auth, error } = await client.auth.getUser(jwt);
  if (error || !auth.user) return unauthorized;

  const { data: staff, error: staffError } = await client
    .from("admin_users")
    .select("role, is_active")
    .eq("id", auth.user.id)
    .maybeSingle();
  if (staffError) throw staffError;
  if (!staff?.is_active || !allowed.includes(staff.role))
    return {
      response: apiError("FORBIDDEN", "This account has no access.", 403),
    };
  return { userId: auth.user.id };
}
