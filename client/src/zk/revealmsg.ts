/** The exact message a wallet signs to make one ZK position public. Shared by the pilot page (signs it) and the social server (rebuilds and verifies it). No dependencies. */
export const revealMessage = (account: string, owner: string): string => `Ringside reveal v1\naccount: ${account}\nowner: ${owner}\nposition: public`;
