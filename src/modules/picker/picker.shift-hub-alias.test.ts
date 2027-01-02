import { dedupeHubShiftSlots } from './picker.shift.service';

describe('dedupeHubShiftSlots', () => {
  const day = new Date('2027-01-01T18:30:00.000Z');

  it('keeps one Sodakku Adyar slot when the same template exists under ObjectId and DS-Adyar-01', () => {
    const kept = dedupeHubShiftSlots(
      [
        {
          _id: 'legacy',
          templateId: 'tpl-1',
          warehouseKey: 'DS-Adyar-01',
          date: day,
          startTime: '14:35',
          endTime: '23:00',
        },
        {
          _id: 'store',
          templateId: 'tpl-1',
          warehouseKey: '6b34cbde32376441892de1ec',
          date: day,
          startTime: '14:35',
          endTime: '23:00',
        },
      ],
      'DS-01',
    );
    expect(kept.map((row) => row._id)).toEqual(['store']);
  });

  it('keeps the slot the picker already booked even when it uses the legacy hub key', () => {
    const kept = dedupeHubShiftSlots(
      [
        {
          _id: 'legacy',
          templateId: 'tpl-1',
          warehouseKey: 'DS-Adyar-01',
          date: day,
          startTime: '14:35',
          endTime: '23:00',
        },
        {
          _id: 'store',
          templateId: 'tpl-1',
          warehouseKey: '6b34cbde32376441892de1ec',
          date: day,
          startTime: '14:35',
          endTime: '23:00',
        },
      ],
      'DS-01',
      new Set(['legacy']),
    );
    expect(kept.map((row) => row._id)).toEqual(['legacy']);
  });
});

