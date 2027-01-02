jest.mock('./hhd.models', () => ({
  HHDAssignmentLog: {},
  HHDOrder: {},
  HHDUser: {},
}));
jest.mock('./hhd.notification.service', () => ({
  emitHhdAssignmentEvent: jest.fn(),
  notifyHhdOrderAssignment: jest.fn(),
}));
jest.mock('../store/dark-store.model', () => ({ DarkStore: {} }));
jest.mock('../picker/picker.models', () => ({
  PickerShiftAssignment: {},
  PickerUser: {},
  PickerWorkLocation: {},
}));

import { pickersMatchingHub, type OnShiftPicker } from './hhd.shift-assign';

function picker(id: string, hubs: string[]): OnShiftPicker {
  return {
    hhdUserId: id,
    name: id,
    hubKeys: new Set(hubs.map((hub) => hub.toLowerCase())),
    demo: false,
  };
}

describe('pickersMatchingHub', () => {
  it('does not give a DS-01 order to the only picker when that picker is on DS-02', () => {
    const only = picker('hhd-ds-02', ['DS-02']);
    const matched = pickersMatchingHub([only], new Set(['ds-01']));
    expect(matched).toEqual([]);
  });

  it('keeps a picker whose hub aliases overlap the order store', () => {
    const adyar = picker('hhd-ds-01', ['ds-01', '6b34cbde32376441892de1ec']);
    const other = picker('hhd-ds-02', ['ds-02']);
    const matched = pickersMatchingHub([adyar, other], new Set(['ds-01']));
    expect(matched.map((row) => row.hhdUserId)).toEqual(['hhd-ds-01']);
  });
});
