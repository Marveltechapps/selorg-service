import { pickerApplicationGaps, resumeWizardStep } from './picker.onboarding.progress';

const empty = {
  hasAadhaar: false,
  hasPan: false,
  hasBank: false,
};

describe('pickerApplicationGaps', () => {
  it('treats a brand-new account as not registered', () => {
    const gaps = pickerApplicationGaps({ ...empty, faceStatus: 'pending' });
    expect(gaps.map((gap) => gap.step)).toEqual(['profile', 'work', 'kyc', 'face', 'bank']);
    expect(gaps[0]?.wizardStep).toBe(1);
  });

  it('does not treat the default face status as a captured photo', () => {
    const gaps = pickerApplicationGaps({
      ...empty,
      name: 'Asha',
      dob: '1998-01-01',
      gender: 'female',
      locationType: 'darkstore',
      currentLocationId: 'hub-1',
      hasAadhaar: true,
      hasPan: true,
      faceStatus: 'pending',
      hasBank: true,
    });
    expect(gaps).toEqual([{ step: 'face', wizardStep: 7, reason: 'Complete face verification.' }]);
  });

  it('reports no gaps once every picker section is stored', () => {
    expect(pickerApplicationGaps({
      name: 'Asha',
      dob: '1998-01-01',
      gender: 'female',
      locationType: 'darkstore',
      currentLocationId: 'hub-1',
      hasAadhaar: true,
      hasPan: true,
      faceStatus: 'pending',
      faceImageUrl: 'https://cdn.example/face.jpg',
      hasBank: true,
    })).toEqual([]);
  });

  it('asks for a location type before a hub', () => {
    const gaps = pickerApplicationGaps({
      ...empty,
      name: 'Asha',
      dob: '1998-01-01',
      gender: 'female',
    });
    expect(gaps.find((gap) => gap.step === 'work')?.wizardStep).toBe(2);
  });
});

describe('resumeWizardStep', () => {
  it('returns to the earliest missing section', () => {
    const gaps = pickerApplicationGaps({ ...empty, faceStatus: 'pending', name: 'Asha', dob: '1998-01-01', gender: 'female' });
    expect(resumeWizardStep(8, gaps)).toBe(2);
  });

  it('does not skip ahead of the stored step', () => {
    const gaps = pickerApplicationGaps({ ...empty, faceStatus: 'pending' });
    expect(resumeWizardStep(1, gaps)).toBe(1);
  });
});
