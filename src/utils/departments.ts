import type { WiroClient } from '../client.js';
import {
  amountPerPeriod,
  memberCount,
  peopleText,
  resolveMembers,
  sameId,
  type ControlsWorkspace,
  type LimitMember,
  type LimitRow,
  type MemberChoice,
} from './controls.js';
import { oneLine, quotedSpan } from './quoted-text.js';

// Departments: a team's spend limits of scope group. A department is its limit, a name and the members who share one
// monthly amount, and its guid is the limit's. Wiro takes the whole member list, so putting people in and taking them
// out is worked out here from the department as it is, and a name or a member list that stays is left out of the call.

/** What a call changes of a department, besides its amount and its alert. */
export interface DepartmentArgs {
  new_name?: string;
  add_members?: string[];
  remove_members?: string[];
}

export const DEPARTMENT_FIELDS = ['new_name', 'add_members', 'remove_members'] as const;

/** At most this many of a team's departments are named in an error. */
const NAMED_DEPARTMENTS = 10;

function departmentsOf(limits: LimitRow[]): LimitRow[] {
  return limits.filter(row => row.scope === 'group');
}

/** The department a call names, by its name or guid. A team has one of each name, whatever its capitals. */
export function findDepartment(limits: LimitRow[], value: string): LimitRow | undefined {
  const wanted = oneLine(value).toLowerCase();
  const departments = departmentsOf(limits);
  return departments.find(row => row.target.toLowerCase() === wanted)
    ?? departments.find(row => oneLine(row.targetName ?? '').toLowerCase() === wanted);
}

/** Why a change needs more: the team has no department of that name, so this would make a new one. */
export function newDepartmentText(name: string, limits: LimitRow[]): string {
  const names = departmentsOf(limits).slice(0, NAMED_DEPARTMENTS).map(row => quotedSpan(row.targetName ?? row.target));
  return `No department called ${quotedSpan(name)} is in this team${names.length > 0 ? ` (it has ${names.join(', ')})` : ''}. `
    + 'A new one needs amount_usd, its limit in USD a month, and add_members, the people in it.';
}

export interface DepartmentPeople {
  adding: MemberChoice[];
  removing: MemberChoice[];
}

/** The people a call puts in a department and takes out of it, each by user id. */
export async function departmentPeople(client: WiroClient, args: DepartmentArgs, workspace: ControlsWorkspace, signal?: AbortSignal): Promise<DepartmentPeople> {
  const adding = args.add_members ? await resolveMembers(client, 'add_members', args.add_members, workspace, signal) : [];
  const removing = args.remove_members ? await resolveMembers(client, 'remove_members', args.remove_members, workspace, signal) : [];
  const both = adding.find(person => removing.some(other => sameId(other.uuid, person.uuid)));
  if (both) throw new Error(`${quotedSpan(both.name ?? both.uuid)} is in add_members and in remove_members: name each person in one of them.`);
  return { adding, removing };
}

export interface DepartmentDraft {
  /** What Set gets: the name and the member list, each only when the call changes it. */
  body: { name?: string; members?: string[] };
  joining: MemberChoice[];
  leaving: MemberChoice[];
  /** What the call asked for that is so already. */
  notes: string[];
}

/** The department after a change, from how it is now (null for a new one). Throws when nobody would be left in it. */
export function departmentDraft(existing: LimitRow | null, name: string, people: DepartmentPeople): DepartmentDraft {
  const current = existing?.members ?? [];
  const memberOf = (person: MemberChoice) => current.find(member => sameId(member.uuid, person.uuid));
  const joining = people.adding.filter(person => !memberOf(person));
  const leaving = people.removing.filter(person => memberOf(person));
  const members = [
    ...current.map(member => member.uuid).filter(uuid => !leaving.some(person => sameId(person.uuid, uuid))),
    ...joining.map(person => person.uuid),
  ];
  if (members.length === 0) {
    throw new Error(existing
      ? `That would leave nobody in department ${quotedSpan(name)}, and a department has at least one member. To delete it, use action remove.`
      : 'A new department needs add_members: the people in it, by e-mail or user id.');
  }
  const namesOf = (list: MemberChoice[]) => list.map(person => quotedSpan(memberOf(person)?.name ?? person.name ?? person.uuid)).join(', ');
  const alreadyIn = existing ? people.adding.filter(person => memberOf(person)) : [];
  const notIn = people.removing.filter(person => !memberOf(person));
  return {
    body: {
      ...(!existing || existing.targetName !== name ? { name } : {}),
      ...(!existing || joining.length > 0 || leaving.length > 0 ? { members } : {}),
    },
    joining,
    leaving,
    notes: [
      ...(alreadyIn.length > 0 ? [`Already in it: ${namesOf(alreadyIn)}.`] : []),
      ...(notIn.length > 0 ? [`Not in it, so not taken out: ${namesOf(notIn)}.`] : []),
    ],
  };
}

export interface DepartmentChange {
  joins: LimitMember[];
  leaves: LimitMember[];
  newName?: string;
}

/** What differs between two versions of a department, as Wiro answered them. */
export function departmentChange(before: LimitRow | null, after: LimitRow): DepartmentChange {
  const missingFrom = (list: LimitMember[] = [], other: LimitMember[] = []) => list.filter(member => !other.some(candidate => sameId(candidate.uuid, member.uuid)));
  return {
    joins: missingFrom(after.members, before?.members),
    leaves: missingFrom(before?.members, after.members),
    ...(before && after.targetName && after.targetName !== before.targetName ? { newName: after.targetName } : {}),
  };
}

/** The question a department's change summary asks, in one sentence. */
export function departmentQuestion(name: string, before: LimitRow | null, after: LimitRow, change: DepartmentChange): string {
  const count = after.members?.length ?? 0;
  if (!before) return `Make department ${quotedSpan(name)} with ${memberCount(count)} and a limit of ${amountPerPeriod(after.amountUsd, 'month')}?`;
  const parts = [
    ...(change.newName ? [`rename it to ${quotedSpan(change.newName)}`] : []),
    ...(change.joins.length > 0 ? [`put in ${peopleText(change.joins)}`] : []),
    ...(change.leaves.length > 0 ? [`take out ${peopleText(change.leaves)}`] : []),
    ...(before.amountUsd !== after.amountUsd ? [`set its limit to ${amountPerPeriod(after.amountUsd, 'month')}`] : []),
    ...(before.alertPercent !== after.alertPercent
      ? [after.alertPercent === null ? 'turn its alert email off' : `send its alert email at ${after.alertPercent}%`]
      : []),
  ];
  return `Change department ${quotedSpan(name)}: ${parts.join('; ')}?`;
}

/** The lines of a department's summary that say who is in it and what changes. */
export function departmentLines(before: LimitRow | null, after: LimitRow, change: DepartmentChange): string[] {
  const members = after.members ?? [];
  return [
    ...(change.newName ? [`**New name:** ${quotedSpan(change.newName)}`] : []),
    ...(before && change.joins.length > 0 ? [`**Joins:** ${peopleText(change.joins)}`] : []),
    ...(change.leaves.length > 0 ? [`**Leaves:** ${peopleText(change.leaves)}`] : []),
    `**${before && (change.joins.length > 0 || change.leaves.length > 0) ? 'Members after' : 'Members'}:** ${members.length}: ${peopleText(members)}`,
  ];
}

/** What to say about who joins and who leaves: what they take along, and another department they are in. */
export function peopleNotes(before: LimitRow | null, after: LimitRow, change: DepartmentChange, limits: LimitRow[]): string[] {
  const others = departmentsOf(limits).filter(row => !sameId(row.target, after.target || before?.target || ''));
  return [
    ...(before && change.joins.length > 0 ? ['Who joins brings along what they spent in the team this month, also from before they joined.'] : []),
    ...(change.leaves.length > 0 ? ['Who leaves takes what they spent this month out of the department\'s total. They stay in the team.'] : []),
    ...others.flatMap(row => {
      const people = change.joins.filter(person => row.members?.some(member => sameId(member.uuid, person.uuid)));
      return people.length > 0
        ? [`Also in department ${quotedSpan(row.targetName ?? row.target)}: ${peopleText(people)}. Both departments' limits apply to them.`]
        : [];
    }),
  ];
}
