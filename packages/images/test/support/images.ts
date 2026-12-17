// The images, as their Dockerfiles and entrypoints must state them. The structural test reads the
// files against this; the image tests run the images against it.

export interface Spec {
  readonly name: string;
  readonly dockerfile: string;
  readonly entrypoint: string;
  /** The program's user, and whether the base image already has it. */
  readonly user: string;
  readonly userFromBase: boolean;
  readonly home: string;
  /** The program, as installed under `/usr/local/bin`, and its hard time limit. */
  readonly program: string;
  readonly limit: string;
}

export const PUBLISHER: Spec = {
  name: "publisher",
  dockerfile: "publisher/Dockerfile",
  entrypoint: "publisher/entrypoint.sh",
  user: "git",
  userFromBase: false,
  home: "/home/git",
  program: "mergeloop-publisher",
  limit: "25m",
};

export const SPECS: ReadonlyArray<Spec> = [PUBLISHER];

/** Where every box is told its mailbox is. */
export const REMOTE = "http://job.mergeloop.internal/jobs/self";
