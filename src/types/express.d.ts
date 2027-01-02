import type { Membership, Project, Property, PropertyRole } from '@prisma/client';

declare global {
  namespace Express {
    interface Request {
      userId?: string;
      /** The signed-in person's membership of the project in the URL (project routes). */
      member?: Membership & { project: Project };
      /** The signed-in person's place in the property in the URL (property routes). */
      propertyAccess?: { property: Property; userId: string; role: PropertyRole | 'TENANT'; unitIds: string[]; leaseIds: string[] };
    }
  }
}
export {};
