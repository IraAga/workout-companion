import { describe, expect, it } from 'vitest';
import { catalog } from './catalog';
import { createStore } from './store';
import type { ExerciseDef } from './types';
import { KEYS, type KeyValueStore } from './storage';

const gym = catalog.programs.find((p) => p.id === 'gym')!;
const liftA = gym.sessions.find((s) => s.id === 'lift-a')!;
const deadlift = liftA.exercises[0]!;

function memoryStore(): KeyValueStore {
  const data = new Map<string, string>();
  return {
    get: (k) => data.get(k) ?? null,
    set: (k, v) => void data.set(k, v),
    remove: (k) => void data.delete(k),
  };
}

function setup() {
  const kv = memoryStore();
  let t = 1000;
  const store = createStore({ store: kv, now: () => t });
  store.setProgram('gym');
  store.setSession('lift-a');
  return { kv, store, advance: (ms: number) => { t += ms; }, at: () => t };
}

function fillFirstSets(store: ReturnType<typeof setup>['store']) {
  store.setRow(deadlift.id, 0, 'kg', '60');
  store.setRow(deadlift.id, 0, 'reps', '4');
  store.setRow(deadlift.id, 2, 'kg', '57.5');
  store.setRow(deadlift.id, 2, 'reps', '4');
}

describe('store save', () => {
  it('creates a session, drops empty rows and clears the draft', () => {
    const { store, kv } = setup();
    expect(store.program().id).toBe('gym');
    expect(store.session().id).toBe('lift-a');

    fillFirstSets(store);
    expect(store.counts()).toEqual({ ex: 1, sets: 2 });

    const res = store.save();
    expect(res.ok).toBe(true);
    expect(store.sessions).toHaveLength(1);
    const saved = store.sessions[0]!;
    expect(saved.id).toBe('s1000');
    expect(saved.exercises).toHaveLength(1);
    expect(saved.exercises[0]!.sets).toHaveLength(2);
    expect(saved.exercises[0]!.sets[0]).toEqual({ kg: 60, reps: 4 });

    const drafts = JSON.parse(kv.get(KEYS.drafts) ?? '{}') as Record<string, unknown>;
    expect(drafts['gym/lift-a']).toBeUndefined();
    expect(store.counts()).toEqual({ ex: 0, sets: 0 });
  });

  it('refuses an empty session and invalid numbers', () => {
    const { store } = setup();
    const empty = store.save();
    expect(empty.ok).toBe(false);

    store.setRow(deadlift.id, 0, 'kg', 'heavy');
    const bad = store.save();
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.errors[0]!.kind).toBe('field');
  });
});

describe('store edit', () => {
  it('updates in place, keeping id and ts, and restores the previous draft', () => {
    const { store, advance } = setup();
    fillFirstSets(store);
    store.setRow(liftA.exercises[1]!.id, 0, 'reps', '4'); // keep a draft around? no, dies on save
    store.save();
    const id = store.sessions[0]!.id;
    const ts = store.sessions[0]!.ts;

    // A fresh draft exists for the next workout.
    store.setRow(deadlift.id, 0, 'kg', '62');

    advance(5000);
    expect(store.startEdit(id)).toBe(true);
    expect(store.editingId).toBe(id);
    expect(store.rows(deadlift.id)[0]!.kg).toBe('60');

    store.setRow(deadlift.id, 0, 'kg', '65');
    const res = store.save();
    expect(res.ok).toBe(true);

    expect(store.sessions).toHaveLength(1);
    expect(store.sessions[0]!.id).toBe(id);
    expect(store.sessions[0]!.ts).toBe(ts);
    expect(store.sessions[0]!.rev).toBe(6000);
    expect(store.sessions[0]!.exercises[0]!.sets[0]!.kg).toBe(65);
    expect(store.editingId).toBeNull();
    // The draft that existed before the edit came back.
    expect(store.rows(deadlift.id)[0]!.kg).toBe('62');
  });

  it('cancel restores selection and the pre-edit draft', () => {
    const { store } = setup();
    fillFirstSets(store);
    store.save();
    const id = store.sessions[0]!.id;

    store.setRow(deadlift.id, 0, 'kg', '70');
    store.startEdit(id);
    store.setRow(deadlift.id, 0, 'kg', '99');
    store.cancelEdit();

    expect(store.editingId).toBeNull();
    expect(store.program().id).toBe('gym');
    expect(store.session().id).toBe('lift-a');
    expect(store.rows(deadlift.id)[0]!.kg).toBe('70');
  });
});

describe('store delete', () => {
  it('removes and undoes at the same index', () => {
    const { store } = setup();
    fillFirstSets(store);
    store.save();
    const id = store.sessions[0]!.id;

    store.remove(id);
    expect(store.sessions).toHaveLength(0);
    expect(store.pendingDelete()?.session.id).toBe(id);

    store.undoRemove();
    expect(store.sessions).toHaveLength(1);
    expect(store.sessions[0]!.id).toBe(id);
    expect(store.pendingDelete()).toBeNull();
  });
});

describe('store drafts', () => {
  it('keeps drafts per program/session key', () => {
    const { store } = setup();
    store.setRow(deadlift.id, 0, 'kg', '60');

    store.setSession('lift-b');
    store.setRow('barbell-bench-press', 0, 'kg', '32.5');

    store.setSession('lift-a');
    expect(store.rows(deadlift.id)[0]!.kg).toBe('60');

    store.setSession('lift-b');
    expect(store.rows('barbell-bench-press')[0]!.kg).toBe('32.5');
  });

  it('discard clears only the current draft', () => {
    const { store } = setup();
    store.setRow(deadlift.id, 0, 'kg', '60');
    store.setSession('lift-b');
    store.setRow('barbell-bench-press', 0, 'kg', '30');

    store.setSession('lift-a');
    store.discard();
    expect(store.counts().sets).toBe(0);

    store.setSession('lift-b');
    expect(store.rows('barbell-bench-press')[0]!.kg).toBe('30');
  });
});


describe('store dates', () => {
  const at = (y: number, m: number, d: number): number => new Date(y, m - 1, d, 10, 0, 0).getTime();

  it('does not create a draft just by asking for the start date', () => {
    const kv = memoryStore();
    const store = createStore({ store: kv, now: () => at(2026, 12, 2) });
    store.setProgram('gym');
    store.setSession('lift-a');

    expect(store.startDate()).toBe('2026-12-02');
    expect(kv.get(KEYS.drafts)).toBeNull();
  });

  it('moves an empty stale draft to today', () => {
    const kv = memoryStore();
    kv.set(KEYS.drafts, JSON.stringify({
      'gym/lift-a': { sets: {}, note: '', date: '2026-11-17' },
    }));
    const store = createStore({ store: kv, now: () => at(2026, 12, 2) });
    store.setProgram('gym');
    store.setSession('lift-a');

    expect(store.startDate()).toBe('2026-12-02');
    expect(store.draft().date).toBe('2026-12-02');

    fillFirstSets(store);
    const res = store.save();
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.session.date).toBe('2026-12-02');
  });

  it('keeps the date of a draft that has actual input (resume)', () => {
    const kv = memoryStore();
    kv.set(KEYS.drafts, JSON.stringify({
      'gym/lift-a': {
        sets: { [deadlift.id]: [{ kg: '60', reps: '4' }] },
        note: '',
        date: '2026-11-17',
      },
    }));
    const store = createStore({ store: kv, now: () => at(2026, 12, 2) });
    store.setProgram('gym');
    store.setSession('lift-a');

    expect(store.startDate()).toBe('2026-11-17');
  });

  it('keeps a date the user picks, even on an empty draft', () => {
    const kv = memoryStore();
    const store = createStore({ store: kv, now: () => at(2026, 12, 2) });
    store.setProgram('gym');
    store.setSession('lift-a');

    store.setDate('2026-11-29');
    expect(store.startDate()).toBe('2026-11-29');
    expect(store.draft().date).toBe('2026-11-29');
  });

  it('defaults the next workout to the day it starts, not the last save', () => {
    const kv = memoryStore();
    let t = at(2026, 11, 28);
    const store = createStore({ store: kv, now: () => t });
    store.setProgram('gym');
    store.setSession('lift-a');

    fillFirstSets(store);
    const res = store.save();
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.session.date).toBe('2026-11-28');

    t = at(2026, 12, 2);
    expect(store.startDate()).toBe('2026-12-02');
    expect(store.draft().date).toBe('2026-12-02');
  });
});

describe('store draft state', () => {
  const at = (y: number, m: number, d: number): number => new Date(y, m - 1, d, 10, 0, 0).getTime();

  it('reports an in-progress workout and clears it on save', () => {
    const { store } = setup();
    expect(store.draftState()).toEqual({ active: false, sets: 0, exercises: 0 });

    store.setDate('2026-12-02');
    expect(store.draftState().active).toBe(false);

    store.setRow(deadlift.id, 0, 'kg', '60');
    expect(store.draftState()).toEqual({ active: true, sets: 1, exercises: 1 });

    store.save();
    expect(store.draftState()).toEqual({ active: false, sets: 0, exercises: 0 });
  });

  it('counts an opened workout as active even before any set is typed', () => {
    const kv = memoryStore();
    const store = createStore({ store: kv, now: () => at(2026, 12, 2) });
    store.setProgram('gym');
    store.setSession('lift-a');

    store.openDraft();
    expect(store.draftState()).toEqual({ active: true, sets: 0, exercises: 0 });
    expect(store.draft().open).toBe(true);

    // Survives a reload: the draft is still the open workout.
    const again = createStore({ store: kv, now: () => at(2026, 12, 2) });
    again.setProgram('gym');
    again.setSession('lift-a');
    expect(again.draftState().active).toBe(true);

    again.discard();
    expect(again.draftState().active).toBe(false);
  });

  it('keeps the date of an open workout when it is resumed later', () => {
    const kv = memoryStore();
    let t = at(2026, 12, 2);
    const store = createStore({ store: kv, now: () => t });
    store.setProgram('gym');
    store.setSession('lift-a');
    store.openDraft();

    t = at(2026, 12, 5);
    expect(store.startDate()).toBe('2026-12-02');
  });

  it('treats a note as input, and discard clears the state', () => {
    const { store } = setup();
    store.setNote('felt good, left knee a bit sore');
    expect(store.draftState()).toEqual({ active: true, sets: 0, exercises: 0 });

    store.discard();
    expect(store.draftState()).toEqual({ active: false, sets: 0, exercises: 0 });
  });

  it('reading the state does not create a draft', () => {
    const kv = memoryStore();
    const store = createStore({ store: kv, now: () => 1000 });
    store.setProgram('gym');
    store.setSession('lift-a');

    expect(store.draftState().active).toBe(false);
    expect(kv.get(KEYS.drafts)).toBeNull();
  });
});

describe('store exercises', () => {
  const facePull: ExerciseDef = {
    id: 'x-face-pull', title: 'Face Pull', hint: 'band', sets: 3,
    target: '3x12', unit: 'reps', suggested: '', bw: false, custom: true,
  };

  it('adds an exercise to the plan and saves its sets', () => {
    const { store, kv } = setup();
    store.addExercise(facePull);
    expect(store.exercises().map((e) => e.id)).toContain('x-face-pull');
    expect(store.exercises()).toHaveLength(7);

    const plan = JSON.parse(kv.get(KEYS.plan) ?? '{}') as Record<string, ExerciseDef[]>;
    expect(plan['gym/lift-a']).toHaveLength(7);

    store.setRow('x-face-pull', 0, 'kg', '15');
    store.setRow('x-face-pull', 0, 'reps', '12');
    store.save();

    const last = store.sessions[0]!.exercises.at(-1)!;
    expect(last.id).toBe('x-face-pull');
    expect(last.sets[0]).toEqual({ kg: 15, reps: 12 });
  });

  it('reorders the plan and persists the order', () => {
    const { store, kv } = setup();
    const ids = store.exercises().map((e) => e.id).reverse();
    store.reorderExercises(ids);
    expect(store.exercises()[0]!.id).toBe(ids[0]);

    const plan = JSON.parse(kv.get(KEYS.plan) ?? '{}') as Record<string, ExerciseDef[]>;
    expect(plan['gym/lift-a']![0]!.id).toBe(ids[0]);

    store.moveExercise(0, 1);
    expect(store.exercises()[1]!.id).toBe(ids[0]);
  });

  it('adds and reorders while editing, then saves the new session order', () => {
    const { store } = setup();
    store.setRow(deadlift.id, 0, 'kg', '60');
    store.setRow(deadlift.id, 0, 'reps', '4');
    store.save();
    const id = store.sessions[0]!.id;

    store.startEdit(id);
    store.addExercise(facePull);
    const order = store.exercises().map((e) => e.id).reverse();
    store.reorderExercises(order);
    store.setRow('x-face-pull', 0, 'reps', '12');
    store.save();

    const saved = store.sessions[0]!;
    expect(saved.exercises.map((e) => e.id)).toEqual(order);
    expect(saved.exercises.at(-1)!.id).toBe(order.at(-1));
  });
});

describe('store exercise editing', () => {
  it('changes title, unit and set count, then restores rows', () => {
    const { store } = setup();
    const original = store.exercises()[0]!;

    store.updateExercise({ ...original, title: 'Bike', unit: 'min', target: '20 min', sets: 4 });
    const bike = store.exercises()[0]!;
    expect(bike.title).toBe('Bike');
    expect(bike.unit).toBe('min');
    expect(bike.sets).toBe(1);
    expect(store.rows(original.id)).toHaveLength(1);

    store.updateExercise({ ...bike, title: original.title, unit: 'reps', sets: 2 });
    expect(store.exercises()[0]!.sets).toBe(2);
    expect(store.rows(original.id)).toHaveLength(2);
  });

  it('removes an exercise and its draft rows', () => {
    const { store } = setup();
    const id = store.exercises()[0]!.id;
    store.setRow(id, 0, 'kg', '60');
    store.removeExercise(id);
    expect(store.exercises().some((e) => e.id === id)).toBe(false);
    expect(store.rows(id)).toHaveLength(0);

    store.setRow(store.exercises()[0]!.id, 0, 'kg', '50');
    store.save();
    expect(store.sessions[0]!.exercises.some((e) => e.id === id)).toBe(false);
  });
});
