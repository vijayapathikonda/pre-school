import Dexie, { Table } from 'dexie';
import { Student, DailyObservation, Classroom, SchoolHoliday } from '../types/observation';
import { REAL_CLASSROOMS, REAL_STUDENTS } from './sampleData';
import {
  syncObservationToCloud,
  syncRosterToCloud,
  fetchCloudRoster,
  saveStudentToCloud,
  deleteStudentFromCloud,
} from './tursoClient';

export interface AppSetting {
  key: string;
  value: any;
}

export class PreschoolDatabase extends Dexie {
  classrooms!: Table<Classroom, string>;
  students!: Table<Student, string>;
  observations!: Table<DailyObservation, string>;
  settings!: Table<AppSetting, string>;
  holidays!: Table<SchoolHoliday, string>;

  constructor() {
    super('PreschoolObsDB');
    this.version(5).stores({
      classrooms: 'id, name, ageGroup',
      students: 'id, name, classroomId, classroomName, active, createdAt',
      observations: '++id, studentId, date, [studentId+date], present, recordedAt',
      settings: 'key',
      holidays: 'id, date, category'
    });
    this.version(6).stores({
      holidays: 'id, date, endDate, category'
    });
  }
}

export const db = new PreschoolDatabase();

export const SCHOOL_NAME = 'Pragathi Vidyalaya School';

// Seed initial classrooms and students for Pragathi Vidyalaya School
export async function initializeDatabase(): Promise<void> {
  const schoolMigrated = await db.settings.get('pragathi_migrated_turso_v1');

  // If not yet migrated to Pragathi Vidyalaya School 12-class roster, seed new data
  if (!schoolMigrated) {
    await db.students.clear();
    await db.classrooms.clear();

    // Check if Turso already has the master roster
    try {
      const cloudRoster = await fetchCloudRoster();
      if (cloudRoster && cloudRoster.students.length > 0) {
        await db.classrooms.bulkPut(cloudRoster.classrooms);
        await db.students.bulkPut(cloudRoster.students);
        await db.settings.put({ key: 'schoolName', value: SCHOOL_NAME });
        await db.settings.put({ key: 'activeClassroomId', value: cloudRoster.classrooms[0]?.id || REAL_CLASSROOMS[0].id });
        await db.settings.put({ key: 'adminPin', value: '1234' });
        await db.settings.put({ key: 'pragathi_migrated_turso_v1', value: true });
        return;
      }
    } catch (err) {
      console.warn('Could not fetch initial Turso roster:', err);
    }

    await db.classrooms.bulkAdd(REAL_CLASSROOMS);
    await db.students.bulkAdd(REAL_STUDENTS);

    await db.settings.put({ key: 'schoolName', value: SCHOOL_NAME });
    await db.settings.put({ key: 'activeClassroomId', value: REAL_CLASSROOMS[0].id });
    await db.settings.put({ key: 'adminPin', value: '1234' });
    await db.settings.put({ key: 'pragathi_migrated_turso_v1', value: true });

    // Attempt initial sync to Turso in background
    syncRosterToCloud(REAL_CLASSROOMS, REAL_STUDENTS).catch((err) =>
      console.warn('Initial cloud sync pending:', err)
    );
    return;
  }

  // Explicitly purge legacy demo classrooms if they exist in Dexie
  const legacyClassIds = ['c1', 'c2', 'c3', 'c4', 'c5'];
  for (const cid of legacyClassIds) {
    await db.classrooms.delete(cid);
    await db.students.where('classroomId').equals(cid).delete();
  }

  const classroomCount = await db.classrooms.count();
  if (classroomCount === 0) {
    await db.classrooms.bulkAdd(REAL_CLASSROOMS);
  }

  const studentCount = await db.students.count();
  if (studentCount === 0) {
    await db.students.bulkAdd(REAL_STUDENTS);
  }

  const schoolNameSetting = await db.settings.get('schoolName');
  if (!schoolNameSetting) {
    await db.settings.put({ key: 'schoolName', value: SCHOOL_NAME });
  }
}

// Reset to Pragathi Vidyalaya School roster
export async function resetToPragathiRoster(): Promise<void> {
  await db.students.clear();
  await db.classrooms.clear();
  await db.classrooms.bulkAdd(REAL_CLASSROOMS);
  await db.students.bulkAdd(REAL_STUDENTS);
  await db.settings.put({ key: 'schoolName', value: SCHOOL_NAME });
  await syncRosterToCloud(REAL_CLASSROOMS, REAL_STUDENTS);
}

// Import students from Excel/CSV parsed rows
export async function importStudentsFromRows(
  rows: Array<{ name: string; className: string; notes?: string }>
): Promise<{ added: number; classroomsAdded: number }> {
  const currentClassrooms = await db.classrooms.toArray();

  const normalizeClassKey = (s: string) =>
    s
      .toLowerCase()
      .replace(/shaurya/g, 'shourya')
      .replace(/play\s*home/g, 'playhome')
      .replace(/[^a-z0-9]/g, '');

  const findClassroom = (rawClassName: string): Classroom | undefined => {
    const rawLower = rawClassName.toLowerCase().trim();
    const normalized = normalizeClassKey(rawClassName);

    // 1. Direct name or ID match
    let found = currentClassrooms.find(
      (c) => c.name.toLowerCase().trim() === rawLower || c.id.toLowerCase().trim() === rawLower
    );
    if (found) return found;

    // 2. Normalized key match (e.g. "Nursery Shaurya" -> "nurseryshourya")
    found = currentClassrooms.find(
      (c) => normalizeClassKey(c.name) === normalized || normalizeClassKey(c.id) === normalized
    );
    if (found) return found;

    // 3. Substring match (e.g. "Jnana" matching "Nursery Jnana")
    found = currentClassrooms.find((c) =>
      c.name.toLowerCase().includes(rawLower) || rawLower.includes(c.name.toLowerCase())
    );
    return found;
  };

  let classroomsAddedCount = 0;
  const newStudents: Student[] = [];

  const AVATAR_COLORS = [
    'bg-indigo-600',
    'bg-emerald-600',
    'bg-rose-600',
    'bg-amber-600',
    'bg-blue-600',
    'bg-violet-600',
    'bg-teal-600',
    'bg-purple-600',
    'bg-cyan-600',
    'bg-orange-600'
  ];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const trimmedName = row.name.trim();
    if (!trimmedName) continue;

    const rawClassName = (row.className || 'General').trim();
    let classroom = findClassroom(rawClassName);

    if (!classroom) {
      // Create classroom dynamically if it really does not exist
      const newClass: Classroom = {
        id: `c_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`,
        name: rawClassName,
        ageGroup: 'Preschool'
      };
      await db.classrooms.add(newClass);
      currentClassrooms.push(newClass);
      classroom = newClass;
      classroomsAddedCount++;
    }

    newStudents.push({
      id: `std_${Date.now()}_${i}_${Math.random().toString(36).substr(2, 6)}`,
      name: trimmedName,
      classroomId: classroom.id,
      classroomName: classroom.name,
      avatarColor: AVATAR_COLORS[i % AVATAR_COLORS.length],
      notes: row.notes?.trim() || undefined,
      active: true,
      createdAt: new Date().toISOString()
    });
  }

  if (newStudents.length > 0) {
    await db.students.bulkAdd(newStudents);
    const allClassrooms = await db.classrooms.toArray();
    const res = await syncRosterToCloud(allClassrooms, newStudents);
    if (!res.success) {
      for (const s of newStudents) {
        await queuePendingStudentOp(s.id, 'upsert');
      }
      console.warn('Sync roster to cloud queued after import:', res.error);
    }
  }

  return { added: newStudents.length, classroomsAdded: classroomsAddedCount };
}

// Get observation for student on date
export async function getObservationForStudentDate(studentId: string, date: string): Promise<DailyObservation | undefined> {
  return await db.observations.where({ studentId, date }).first();
}

// Save observation locally, then attempt cloud sync
export async function saveObservation(observation: DailyObservation): Promise<{ id: string; synced: boolean }> {
  const now = new Date().toISOString();
  const existing = await db.observations.where({ 
    studentId: observation.studentId, 
    date: observation.date 
  }).first();

  const id = existing?.id || observation.id || `obs_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  const obsToSave: DailyObservation = {
    ...observation,
    id,
    recordedAt: existing?.recordedAt || observation.recordedAt || now,
    updatedAt: now,
    synced: false
  };

  await db.observations.put(obsToSave);

  // Attempt background sync with Supabase
  const student = await db.students.get(observation.studentId);
  const synced = await syncObservationToCloud(obsToSave, student);
  if (synced) {
    await db.observations.update(id, { synced: true });
  }

  return { id, synced };
}

// Synchronize all pending offline observations with Supabase
export async function syncUnsyncedObservations(): Promise<number> {
  try {
    const unsynced = await db.observations.filter(o => o.synced === false || o.synced === undefined).toArray();
    if (unsynced.length === 0) return 0;

    let syncedCount = 0;
    for (const obs of unsynced) {
      const student = await db.students.get(obs.studentId);
      const success = await syncObservationToCloud(obs, student);
      if (success && obs.id) {
        await db.observations.update(obs.id, { synced: true });
        syncedCount++;
      }
    }
    return syncedCount;
  } catch (err) {
    console.warn('Error syncing pending offline observations:', err);
    return 0;
  }
}

interface PendingStudentOp {
  id: string;
  op: 'upsert' | 'delete';
}

const PENDING_STUDENT_OPS_KEY = 'pending_student_ops';

async function getPendingStudentOps(): Promise<PendingStudentOp[]> {
  const entry = await db.settings.get(PENDING_STUDENT_OPS_KEY);
  return Array.isArray(entry?.value) ? entry.value : [];
}

async function setPendingStudentOps(ops: PendingStudentOp[]): Promise<void> {
  await db.settings.put({ key: PENDING_STUDENT_OPS_KEY, value: ops });
}

async function queuePendingStudentOp(id: string, op: 'upsert' | 'delete'): Promise<void> {
  const ops = await getPendingStudentOps();
  const filtered = ops.filter((item) => item.id !== id);
  filtered.push({ id, op });
  await setPendingStudentOps(filtered);
}

async function clearPendingStudentOp(id: string): Promise<void> {
  const ops = await getPendingStudentOps();
  const filtered = ops.filter((item) => item.id !== id);
  if (filtered.length !== ops.length) {
    await setPendingStudentOps(filtered);
  }
}

/**
 * Flush any offline student additions, edits, or deletions queued on this device.
 */
export async function flushPendingStudentOps(): Promise<void> {
  const ops = await getPendingStudentOps();
  if (ops.length === 0) return;

  const remaining: PendingStudentOp[] = [];
  for (const item of ops) {
    if (item.op === 'delete') {
      const res = await deleteStudentFromCloud(item.id);
      if (!res.success) remaining.push(item);
    } else {
      const student = await db.students.get(item.id);
      if (!student) continue;
      const res = await saveStudentToCloud(student);
      if (!res.success) remaining.push(item);
    }
  }

  await setPendingStudentOps(remaining);
}

/**
 * Save (add or edit) a student locally and sync to Turso Cloud, queueing offline if unreachable.
 */
export async function saveStudentWithSync(
  student: Student
): Promise<{ synced: boolean; error?: string }> {
  await db.students.put(student);
  const res = await saveStudentToCloud(student);
  if (res.success) {
    await clearPendingStudentOp(student.id);
    return { synced: true };
  }
  await queuePendingStudentOp(student.id, 'upsert');
  return { synced: false, error: res.error };
}

/**
 * Soft-delete a student locally and in Turso Cloud, queueing offline if unreachable.
 */
export async function deleteStudentWithSync(
  id: string
): Promise<{ synced: boolean; error?: string }> {
  const existing = await db.students.get(id);
  if (existing) {
    await db.students.put({ ...existing, active: false });
  }
  const res = await deleteStudentFromCloud(id);
  if (res.success) {
    await clearPendingStudentOp(id);
    return { synced: true };
  }
  await queuePendingStudentOp(id, 'delete');
  return { synced: false, error: res.error };
}

/**
 * Reconcile local Dexie roster with authoritative Turso Cloud roster without resurrecting deleted students.
 */
export async function syncRosterFromCloud(): Promise<{
  classrooms: Classroom[];
  students: Student[];
} | null> {
  await flushPendingStudentOps();

  const cloudRoster = await fetchCloudRoster();
  if (!cloudRoster || cloudRoster.students.length === 0) {
    return null;
  }

  const remainingOps = await getPendingStudentOps();
  const pendingIds = new Set(remainingOps.map((o) => o.id));

  if (cloudRoster.classrooms.length > 0) {
    const cloudClassIds = new Set(cloudRoster.classrooms.map((c) => c.id));
    const localClassrooms = await db.classrooms.toArray();
    const staleClassIds = localClassrooms
      .filter((c) => !cloudClassIds.has(c.id))
      .map((c) => c.id);
    if (staleClassIds.length > 0) {
      await db.classrooms.bulkDelete(staleClassIds);
    }
    await db.classrooms.bulkPut(cloudRoster.classrooms);
  }

  const cloudStudentIds = new Set(cloudRoster.students.map((s) => s.id));
  const localStudents = await db.students.toArray();
  const staleStudentIds = localStudents
    .filter((ls) => !cloudStudentIds.has(ls.id) && !pendingIds.has(ls.id))
    .map((ls) => ls.id);
  if (staleStudentIds.length > 0) {
    await db.students.bulkDelete(staleStudentIds);
  }

  // Apply cloud students, preserving any records that still have unsent local changes
  const cloudStudentsToApply = cloudRoster.students.filter((cs) => !pendingIds.has(cs.id));
  if (cloudStudentsToApply.length > 0) {
    await db.students.bulkPut(cloudStudentsToApply);
  }

  const latestClassrooms = await db.classrooms.toArray();
  const activeStudents = await db.students.filter((s) => s.active).toArray();
  return { classrooms: latestClassrooms, students: activeStudents };
}


