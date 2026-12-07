// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';
import { Avatar } from './Avatar';
import { defaultCharacter } from '../models/catalog';

it.each(['almond','round','relaxed'] as const)('clips irises, pupils and highlights to each %s eye', async eyes => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
        await act(async () => root.render(<><Avatar appearance={{...defaultCharacter.appearance, eyes}} /><Avatar appearance={{...defaultCharacter.appearance, eyes}} /></>));
        const ids = new Set<string>();
        for (const avatar of container.querySelectorAll('svg.avatar')) {
            const clips = avatar.querySelectorAll('clipPath[id*="eye-"]');
            expect(clips.length).toBe(2);
            for (const clip of clips) {
                expect(ids.has(clip.id)).toBe(false);
                ids.add(clip.id);
                const group = avatar.querySelector('g[clip-path="url(#' + clip.id + ')"]')!;
                expect(group.querySelectorAll('ellipse').length).toBe(2);
                expect(group.querySelectorAll('circle').length).toBe(1);
                const shape = clip.querySelector('path')!.getAttribute('d');
                expect([...avatar.querySelectorAll('path[fill="#fffaf0"]')].some(path => path.getAttribute('d') === shape)).toBe(true);
            }
        }
    } finally { await act(async () => root.unmount()); }
});
