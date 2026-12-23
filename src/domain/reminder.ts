export interface Reminder {
  id: string;
  routineId: string;
  userId: string;
  conversationKey: string;
  dueAt: number;
  content: string;
}
