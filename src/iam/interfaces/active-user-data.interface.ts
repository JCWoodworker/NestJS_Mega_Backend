import { Role } from '@users/enums/role.enum';

export interface ActiveUserData {
  sub: string;
  email: string;
  exp: number;
  role: Role;
  emailVerified?: boolean;
  refreshTokenId?: string;
  /**
   * Id of the renewal token issued with this access token. Lets sign-out end
   * this device's session and leave the user's other devices signed in.
   */
  sid?: string;
}
