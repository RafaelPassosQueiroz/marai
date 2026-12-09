// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HomeView } from './HomeView';

let root: Root;
let container: HTMLDivElement;

beforeEach(async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root.render(<HomeView
        user={{ id: 'viewer', name: 'Amigo', email: 'viewer@example.test', email_verified: true }}
        conversations={[]} characters={[]} onNew={() => {}} onOpen={() => {}}
    />));
});

afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
});

function button(text: string) {
    return [...container.querySelectorAll<HTMLButtonElement>('button')].find(value =>
        value.textContent?.trim() === text || value.getAttribute('aria-label') === text)!;
}

async function click(element: HTMLElement) {
    expect(element).toBeTruthy();
    await act(async () => { element.focus(); element.click(); });
}

it('adds two clearly labelled dialog triggers after the languages without replacing the existing piggy bank', () => {
    const section = container.querySelector('.home-community')!;
    expect(section.previousElementSibling?.className).toBe('languages-section');
    expect(section.nextElementSibling?.className).toBe('page-footer');
    expect([...section.querySelectorAll('.home-community-copy')].map(value => value.textContent)).toEqual([
        'Sugestões de melhorias', 'Cofrinho do Marai',
    ]);
    for (const trigger of section.querySelectorAll('button')) {
        expect(trigger.getAttribute('aria-haspopup')).toBe('dialog');
    }
    expect(container.querySelector('.contribution-trigger')).not.toBeNull();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
});

it('opens suggestions with the exact Instagram link in a secure new tab and restores focus on Escape', async () => {
    const trigger = button('Sugestões de melhorias');
    await click(trigger);
    const dialog = container.querySelector('[role="dialog"]')!;
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.textContent).toContain('@rafael.queirozxz');
    const link = dialog.querySelector<HTMLAnchorElement>('a')!;
    expect(link.href).toBe('https://www.instagram.com/rafael.queirozxz/');
    expect(link.target).toBe('_blank');
    expect(link.rel.split(' ')).toEqual(expect.arrayContaining(['noopener', 'noreferrer']));
    expect(link.textContent).toContain('Enviar sugestão no Instagram');
    const close = button('Fechar');
    expect(document.activeElement).toBe(close);
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, cancelable: true })));
    expect(document.activeElement).toBe(link);
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(document.body.style.overflow).not.toBe('hidden');
});

it('keeps both piggy-bank buttons on the existing Pix flow and reports clipboard success and failure', async () => {
    const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
    await click(button('Cofrinho do Marai'));
    let dialog = container.querySelector('[role="dialog"]')!;
    expect(dialog.querySelector('h2')?.textContent).toBe('Apoie o Marai');
    const pix = dialog.querySelector<HTMLInputElement>('input')!;
    expect(pix.readOnly).toBe(true);
    expect(pix.value).toBe('rafaelpassosdequeiroz@gmail.com');
    await click(button('Copiar chave Pix'));
    expect(copy).toHaveBeenCalledWith(pix.value);
    expect(dialog.querySelector('[role="status"]')?.textContent).toBe('Chave Pix copiada!');
    copy.mockRejectedValue(new Error('Clipboard denied'));
    await click(button('Copiar chave Pix'));
    expect(dialog.querySelector('[role="status"]')?.textContent).toContain('copiar manualmente');
    await click(button('Fechar'));
    await click(button('Cofrinho'));
    dialog = container.querySelector('[role="dialog"]')!;
    expect(dialog.querySelector('h2')?.textContent).toBe('Apoie o Marai');
    expect(dialog.querySelector('[role="status"]')?.textContent).toBe('');
    expect(container.querySelectorAll('[role="dialog"]')).toHaveLength(1);
});

it('closes either dialog only on an outside click or its close button', async () => {
    for (const label of ['Sugestões de melhorias', 'Cofrinho do Marai']) {
        await click(button(label));
        const dialog = container.querySelector('[role="dialog"]')!;
        await act(async () => dialog.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
        expect(container.querySelector('[role="dialog"]')).not.toBeNull();
        const backdrop = container.querySelector('.modal-backdrop')!;
        await act(async () => backdrop.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
        expect(container.querySelector('[role="dialog"]')).toBeNull();
    }
});
