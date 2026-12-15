export type AuthTokenPayload = {
  sub: string;
  user_id: string;
  tenant_id: string;
  role: string;
  session_id?: string;
  token_type?: 'access' | 'refresh';
};

export type AuthenticatedUserResponse = {
  user_id: string;
  tenant_id: string;
  tenant_code?: string;
  tenant_name?: string;
  username: string | null;
  email: string | null;
  role: string;
  must_change_password?: boolean;
};

export type PublicAuthenticatedUserResponse = Omit<
  AuthenticatedUserResponse,
  'tenant_id' | 'tenant_code' | 'tenant_name'
> & {
  tenant_code: string;
  tenant_name: string;
};

export type AuthenticatedRequest = {
  auth?: AuthenticatedUserResponse;
};

export type UserRole = 'tenant_manager' | 'operator';
