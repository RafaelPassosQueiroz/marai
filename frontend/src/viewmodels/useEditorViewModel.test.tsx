// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { useEditorViewModel } from './useEditorViewModel';
import { defaultAppearances } from '../models/catalog';
import { api } from '../services/api';
import { personaOptions } from '../models/personaOptions';

it('requires name and an explicit voice, applies initial presets and preserves customized appearance on return', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const root = createRoot(document.createElement('div'));
    let vm!: ReturnType<typeof useEditorViewModel>;
    function Harness() { vm = useEditorViewModel(null, async () => {}, async () => {}); return null; }
    try {
        await act(async () => root.render(<Harness />));
        expect(vm.character.name).toBe('');
        expect(vm.character.appearance).toMatchObject({ face: 'oval', hair: 'coils' });
        expect(vm.voiceSelected).toBe(false);
        await act(async () => vm.setStep(2));
        expect(vm.step).toBe(1);
        expect(vm.category).toBe('voice');
        await act(async () => vm.setCharacter({...vm.character, name: 'Maya'}));
        await act(async () => vm.setCategory('hair'));
        expect(vm.category).toBe('voice');
        await act(async () => vm.selectVoice('female'));
        expect(vm.character.appearance).toEqual(defaultAppearances.female);
        await act(async () => vm.selectVoice('male'));
        expect(vm.character.appearance).toEqual(defaultAppearances.male);
        await act(async () => vm.setCategory('hair'));
        await act(async () => vm.appearance('hair', 'braids'));
        await act(async () => vm.appearance('skin', '#67483b'));
        const customized = {...vm.character.appearance};
        await act(async () => vm.setCategory('voice'));
        await act(async () => vm.selectVoice('female'));
        expect(vm.character.appearance).toEqual({...customized, presentation:'feminine'});
        expect(vm.character.name).toBe('Maya');
    } finally { await act(async () => root.unmount()); }
});

it('randomizes only the current step locally while preserving identity and conversation selections', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const root = createRoot(document.createElement('div'));
    let vm!: ReturnType<typeof useEditorViewModel>;
    function Harness() { vm = useEditorViewModel(null, async () => {}, async () => {}); return null; }
    const random = vi.spyOn(Math, 'random').mockReturnValue(.99);
    const generate = vi.spyOn(api, 'surprise');
    try {
        await act(async () => root.render(<Harness />));
        await act(async () => {
            vm.setCharacter({...vm.character,name:'Maya'});
            vm.selectVoice('female');
            vm.setLanguage('fr'); vm.setLevel('C2'); vm.setScene('venice');
        });
        const before = structuredClone(vm.character);
        await act(async () => vm.setStep(1));
        await act(async () => vm.randomizeCurrentStep());
        expect(vm.character.appearance).not.toEqual(before.appearance);
        expect(vm.character.persona).toEqual(before.persona);
        const appearance = structuredClone(vm.character.appearance);
        await act(async () => vm.setStep(2));
        await act(async () => vm.randomizeCurrentStep());
        expect(generate).not.toHaveBeenCalled();
        expect(vm.character.name).toBe('Maya');
        expect(vm.character.voice).toBe('female');
        expect(personaOptions('fr').profession).toContain(vm.character.persona.profession);
        expect(personaOptions('fr').biography).toContain(vm.character.persona.biography);
        expect(vm.character.persona.description_language).toBe('fr');
        expect(vm.character.appearance).toEqual(appearance);
        expect(vm.character.persona.traits).toHaveLength(3);
        expect(vm.character.persona.interests.length).toBeGreaterThanOrEqual(3);
        expect(vm.busy).toBe(false);
        expect([vm.language,vm.level,vm.scene]).toEqual(['fr','C2','venice']);
        const persona = structuredClone(vm.character.persona);
        await act(async () => vm.setStep(0));
        await act(async () => vm.randomizeCurrentStep());
        expect(vm.character.persona).toEqual(persona);
        expect(vm.character.appearance).toEqual(appearance);
    } finally { await act(async () => root.unmount()); random.mockRestore(); generate.mockRestore(); }
});

