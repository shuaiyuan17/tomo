// No imports: the home's scene check (pure, no fs) reads this without loading the pet store.
/** The pet's mood words, as the pet store computes them. */
export const PET_MOODS = ["sleeping", "recovering", "blissful", "happy", "content", "bored", "sad", "miserable", "sick", "hungry"] as const;
export type PetMood = (typeof PET_MOODS)[number];
