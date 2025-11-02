
export enum AppState {
  IDLE,
  INITIALIZING,
  LISTENING,
  PROCESSING,
  SPEAKING,
  ERROR,
}

export interface Coordinates {
  latitude: number;
  longitude: number;
}
