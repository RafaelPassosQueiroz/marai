// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { useEditorViewModel } from './useEditorViewModel';
import { defaultAppearances, defaultCharacter } from '../models/catalog';
import { api } from '../services/api';

it('requires name and an explicit voice, applies initial presets and preserves customized appearance on return', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const root = createRoot(document.createElement('div'));
    let vm!: ReturnType<typeof useEditorViewModel>;
    function Harness() { vm = useEditorViewModel(null, async () => {}, async () => {}); return null; }
    try {
        await act(async () => root.render(<Harness />));
        expect(vm.character.name).toBe('');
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

it('randomizes appearance and personality while preserving identity and all conversation selections', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const root = createRoot(document.createElement('div'));
    let vm!: ReturnType<typeof useEditorViewModel>;
    function Harness() { vm = useEditorViewModel(null, async () => {}, async () => {}); return null; }
    const random = vi.spyOn(Math, 'random').mockReturnValue(.99);
    const generate = vi.spyOn(api, 'surprise').mockResolvedValue({
        name:'Generated name', persona:{...defaultCharacter.persona, biography:'Une nouvelle histoire', profession:'Artiste'},
    });
    try {
        await act(async () => root.render(<Harness />));
        await act(async () => {
            vm.setCharacter({...vm.character,name:'Maya'});
            vm.selectVoice('female');
            vm.setLanguage('fr'); vm.setLevel('C2'); vm.setScene('venice');
        });
        const before = {...vm.character.appearance};
        await act(async () => vm.surprise());
        expect(generate).toHaveBeenCalledWith('fr','female');
        expect(vm.character.name).toBe('Maya');
        expect(vm.character.voice).toBe('female');
        expect(vm.character.persona.profession).toBe('Artiste');
        expect(vm.character.appearance).not.toEqual(before);
        expect([vm.language,vm.level,vm.scene]).toEqual(['fr','C2','venice']);
    } finally { await act(async () => root.unmount()); random.mockRestore(); generate.mockRestore(); }
});

