import { createContext, useContext } from 'react';

/**
 * v2 "需要你决定" card layout (page-visual-hierarchy-v2 Decision): one primary button, reject beside it,
 * secondary actions in a "more" menu. Only the work assistant provides it; the proposals page,
 * the study assistant and other conversations keep the existing card.
 */
const DecisionLayout = createContext(false);

export const DecisionLayoutProvider = DecisionLayout.Provider;
export const useDecisionLayout = () => useContext(DecisionLayout);
