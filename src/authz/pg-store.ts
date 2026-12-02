// AuthzStore over Pulse's Postgres database (schema pulse_app).
import { listAudit, writeAudit } from '../store/admin-audit.js';
import { getAdminUser, knownGroups, listUsers, revokeSessions, setAdmin, setDisabled, userState } from '../store/admin-users.js';
import type { Sql } from '../store/db.js';
import { allGrants, deleteGrant, getGrant, grantsFor, putGrant, updateGrant } from '../store/grants.js';
import type { AuthzStore } from './store.js';

export function pgAuthzStore(sql: Sql): AuthzStore {
  return {
    allGrants: () => allGrants(sql),
    userState: (id) => userState(sql, id),
    listUsers: () => listUsers(sql),
    getUser: (id) => getAdminUser(sql, id),
    setAdmin: (id, v, actorId) => setAdmin(sql, id, v, actorId),
    setDisabled: (id, v, actorId) => setDisabled(sql, id, v, actorId),
    revokeSessions: (id) => revokeSessions(sql, id),
    knownGroups: () => knownGroups(sql),
    grantsFor: (appId) => grantsFor(sql, appId),
    getGrant: (id) => getGrant(sql, id),
    putGrant: (g, actor) => putGrant(sql, g, actor),
    updateGrant: (id, p) => updateGrant(sql, id, p),
    deleteGrant: (id) => deleteGrant(sql, id),
    audit: (actor, action, target) => writeAudit(sql, actor, action, target),
    listAudit: (o) => listAudit(sql, o),
  };
}
