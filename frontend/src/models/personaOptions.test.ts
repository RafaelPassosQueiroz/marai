import { describe, expect, it, vi } from 'vitest';
import { interests, languages, traits } from './catalog';
import { createPersonaRandomizer, personaOptions } from './personaOptions';

describe.each(languages)('prepared personality options in $value', ({ value: language }) => {
    it('has 100 distinct, nonempty options for every text/number field within API constraints', () => {
        const options = personaOptions(language);
        for (const values of Object.values(options)) {
            expect(values).toHaveLength(100);
            expect(new Set<string | number>(values).size).toBe(100);
            expect(values.every(value => String(value).trim().length > 0)).toBe(true);
        }
        expect(options.profession.every(value => value.length <= 80)).toBe(true);
        expect(options.origin.every(value => value.length <= 100)).toBe(true);
        expect(options.biography.every(value => value.length <= 1500)).toBe(true);
        expect(options.age.every(age => Number.isInteger(age) && age >= 18 && age <= 120)).toBe(true);
    });

    it('cycles through every option before repeating, including across cycle boundaries', () => {
        const generate = createPersonaRandomizer();
        const options = personaOptions(language);
        let previous = generate(language);
        for (let cycle = 0; cycle < 3; cycle++) {
            const generated = [previous, ...Array.from({ length: 99 }, () => generate(language))];
            for (const key of ['profession', 'origin', 'age', 'biography'] as const) {
                expect(new Set(generated.map(persona => persona[key]))).toEqual(new Set<string | number>(options[key]));
            }
            const next = generate(language);
            for (const key of ['profession', 'origin', 'age', 'biography'] as const) {
                expect(next[key]).not.toBe(generated.at(-1)![key]);
            }
            previous = next;
        }
    });
});

it('selects existing, distinct chips and excludes incompatible traits and conversation styles', () => {
    const generate = createPersonaRandomizer();
    const styles = new Set<string>();
    for (let i = 0; i < 1000; i++) {
        const persona = generate('pt');
        expect(persona.traits).toHaveLength(3);
        expect(new Set(persona.traits).size).toBe(3);
        expect(persona.traits.every(trait => traits.includes(trait))).toBe(true);
        expect(persona.traits.includes('Introvertido') && persona.traits.includes('Extrovertido')).toBe(false);
        if (persona.style === 'talkative') expect(persona.traits).not.toContain('Introvertido');
        if (persona.style === 'listener') expect(persona.traits).not.toContain('Extrovertido');
        expect(persona.interests.length).toBeGreaterThanOrEqual(3);
        expect(persona.interests.length).toBeLessThanOrEqual(4);
        expect(new Set(persona.interests).size).toBe(persona.interests.length);
        expect(persona.interests.every(interest => interests.includes(interest))).toBe(true);
        styles.add(persona.style);
    }
    expect(styles).toEqual(new Set(['balanced', 'talkative', 'listener']));
});

it.each([0, .999999])('keeps cycles independent between editors with a fixed random source of %s', random => {
    const source = vi.spyOn(Math, 'random').mockReturnValue(random);
    try {
        const first = createPersonaRandomizer();
        const second = createPersonaRandomizer();
        expect(first('pt')).toEqual(second('pt'));
        const values = Array.from({ length: 200 }, () => first('pt'));
        expect(values[99].biography).not.toBe(values[98].biography);
        expect(values[99].profession).not.toBe(values[98].profession);
        expect(new Set(values.slice(0, 99).map(value => value.age)).size).toBe(99);
    } finally { source.mockRestore(); }
});
