# Shared option set and Config JSON renderer for `nixosModules.default` and Kubernetes (`I12`).
rec {
  secretPathType =
    lib:
    lib.types.addCheck lib.types.str (
      s: !builtins.hasContext s && !lib.hasPrefix builtins.storeDir s && lib.hasPrefix "/" s
    );

  mkTierExpertSubmodule =
    {
      lib,
      cfg ? null,
      tier,
      defaultAddress,
      defaultReposDir,
      defaultMemoryDir,
    }:
    let
      submoduleType = lib.types.submodule {
        options = {
          address = lib.mkOption {
            type = lib.types.str;
            default = defaultAddress;
            description = "xmsg address for ${tier}-tier escalations. Prefix with svc: for strict delivery to a direct service.";
          };

          serviceName = lib.mkOption {
            type = lib.types.str;
            default = "genie-expert-${tier}";
            description = "xmsg service name registered by genie-dispatcher@${tier}.";
          };

          reposDir = lib.mkOption {
            type = lib.types.str;
            default = defaultReposDir;
            description = "Read-only source repository directory cloned per thread by ${tier} expert sessions.";
          };

          memoryDir = lib.mkOption {
            type = lib.types.str;
            default = defaultMemoryDir;
            description = "Read-only memory directory exposed to ${tier} expert sessions.";
          };

          model = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = null;
            description = "Optional Claude model override (`--model`) for genie-dispatcher@${tier}.";
          };

          tokenEnvironmentFile = lib.mkOption {
            type = lib.types.nullOr (secretPathType lib);
            default =
              if cfg != null && (cfg.credentialsDir or null) != null then
                "${cfg.credentialsDir}/expert-${tier}-token"
              else
                null;
            defaultText = lib.literalExpression ''if cfg.credentialsDir != null then "''${cfg.credentialsDir}/expert-${tier}-token" else null'';
            example = "/run/agenix/genie-expert-${tier}-token";
            description = "Credential file holding `CLAUDE_CODE_OAUTH_TOKEN=<claude setup-token>` (or raw token) for genie-dispatcher@${tier}, staged via LoadCredential= when `loadCredential` is enabled or read directly from its configured path when `loadCredential` is disabled, and handed off per launch over an SO_PEERPIDFD-verified AF_UNIX socketpair (GI-15).";
          };
        };
      };
    in
    lib.types.coercedTo lib.types.str (address: { inherit address; }) submoduleType;

  mkCommonOptions =
    {
      lib,
      pkgs,
      packages,
      cfg,
      defaultStateDir ? "/var/lib/genie-agent",
      defaultXmsgSocket ? null,
    }:
    let
      secretPath = secretPathType lib;
      sysPackages = packages.${pkgs.stdenv.hostPlatform.system};
    in
    {
      enable = lib.mkEnableOption "genie-agent tiered support expert";

      loadCredential = lib.mkOption {
        type = lib.types.bool;
        default = true;
        description = "Whether systemd units stage configured credential files through LoadCredential=. Set false to read configured credential file paths directly (for example from credentialsDir or a projected volume).";
      };

      credentialsDir = lib.mkOption {
        type = lib.types.nullOr secretPath;
        default = null;
        example = "/run/secrets/genie-agent";
        description = "Optional directory holding plain credential files (`model-key`, `s3-secret-key`, `expert-public-token`, `expert-trusted-token`). Explicit per-credential `*File` options take precedence.";
      };

      package = lib.mkOption {
        type = lib.types.package;
        default = sysPackages.genie-root;
        defaultText = lib.literalExpression "genie-agent.packages.\${system}.genie-root";
        description = "The genie-root package to run for Tier 1 composition root.";
      };

      operatingMemoryPackage = lib.mkOption {
        type = lib.types.package;
        default = sysPackages.operating-memory;
        defaultText = lib.literalExpression "genie-agent.packages.\${system}.operating-memory";
        description = "The pinned operating-memory package mounted at /memory for Tier 1.";
      };

      piPackage = lib.mkOption {
        type = lib.types.package;
        default = pkgs.pi-coding-agent;
        defaultText = lib.literalExpression "pkgs.pi-coding-agent";
        description = "The pi-coding-agent package used by Tier 1.";
      };

      stateDir = lib.mkOption {
        type = lib.types.path;
        default = defaultStateDir;
        description = "Base directory for genie-agent persistent state.";
      };

      stateRoot = lib.mkOption {
        type = lib.types.path;
        default = "${cfg.stateDir}/state";
        defaultText = lib.literalExpression "\"\${cfg.stateDir}/state\"";
        description = "Directory for per-thread state and transcripts (P2).";
      };

      storeRoot = lib.mkOption {
        type = lib.types.path;
        default = "${cfg.stateDir}/store";
        defaultText = lib.literalExpression "\"\${cfg.stateDir}/store\"";
        description = "Directory for per-thread throwaway Nix evaluation stores (E1/P3).";
      };

      mirror = lib.mkOption {
        default = { };
        description = "Git mirror and worktree storage settings (P1/P6/P7).";
        type = lib.types.submodule {
          options = {
            mirrorRoot = lib.mkOption {
              type = lib.types.path;
              default = "${cfg.stateDir}/mirrors";
              defaultText = lib.literalExpression "\"\${cfg.stateDir}/mirrors\"";
              description = "Directory for bare git mirrors.";
            };

            worktreeRoot = lib.mkOption {
              type = lib.types.path;
              default = "${cfg.stateDir}/worktrees";
              defaultText = lib.literalExpression "\"\${cfg.stateDir}/worktrees\"";
              description = "Directory for per-thread git worktrees.";
            };

            maxRepoBytes = lib.mkOption {
              type = lib.types.nullOr lib.types.ints.positive;
              default = null;
              description = "Optional per-repository byte cap (defaults to P6's 2 GiB cap).";
            };

            quotaBytes = lib.mkOption {
              type = lib.types.nullOr lib.types.ints.positive;
              default = null;
              description = "Optional total mirror quota in bytes (defaults to P7's 32 GiB quota).";
            };

            fetchTimeoutMs = lib.mkOption {
              type = lib.types.nullOr lib.types.ints.positive;
              default = null;
              description = "Optional git fetch timeout in milliseconds.";
            };
          };
        };
      };

      model = lib.mkOption {
        description = "Tier 1 OpenAI-compatible model endpoint configuration.";
        type = lib.types.submodule {
          options = {
            baseUrl = lib.mkOption {
              type = lib.types.str;
              example = "http://10.9.2.2:18020/v1";
              description = "OpenAI-compatible base URL (ending in /v1).";
            };

            api = lib.mkOption {
              type = lib.types.str;
              default = "openai-completions";
              description = "pi model API adapter name.";
            };

            id = lib.mkOption {
              type = lib.types.str;
              default = "qwen3.6-35b-a3b";
              description = "Model identifier.";
            };

            keyFile = lib.mkOption {
              type = secretPath;
              default =
                if cfg.credentialsDir != null then
                  "${cfg.credentialsDir}/model-key"
                else
                  throw "services.genie-agent.model.keyFile (or services.genie-agent.credentialsDir) must be set";
              defaultText = lib.literalExpression ''"\${cfg.credentialsDir}/model-key" when cfg.credentialsDir != null'';
              example = "/run/secrets/hyperqwen-api-key";
              description = "Path to the model API key file (must not be in /nix/store). Defaults to `\${cfg.credentialsDir}/model-key` when `credentialsDir` is set.";
            };
          };
        };
      };

      tier1 = lib.mkOption {
        description = "Tier 1 tool, SearXNG, and lifecycle settings.";
        type = lib.types.submodule {
          options = {
            searxngUrl = lib.mkOption {
              type = lib.types.str;
              example = "http://10.11.0.24:8080";
              description = "SearXNG base URL for web_search.";
            };

            cluster = lib.mkOption {
              type = lib.types.listOf lib.types.str;
              default = [ ];
              description = "Additional internal cluster CIDRs/hosts refused by web_fetch.";
            };

            memoryRoot = lib.mkOption {
              type = lib.types.str;
              default = "/memory";
              description = "Path where operating-memory is mounted for Tier 1.";
            };

            executor = lib.mkOption {
              type = lib.types.nullOr (lib.types.attrsOf lib.types.anything);
              default = null;
              description = "Explicit separate-container command/stop pair and socket mapping. See docs/executors.md. Only the per-thread socket directory is shared.";
            };

            questionTimeoutMs = lib.mkOption {
              type = lib.types.nullOr lib.types.ints.positive;
              default = null;
              description = "Optional per-question deadline in milliseconds.";
            };

            checkinMs = lib.mkOption {
              type = lib.types.nullOr lib.types.ints.positive;
              default = null;
              description = "Optional check-in interval in milliseconds.";
            };

            maxConcurrentTurns = lib.mkOption {
              type = lib.types.ints.positive;
              default = 2;
              description = "Maximum concurrent Tier 1 pi turns (FIFO turn-slot semaphore, GL1).";
            };

            maxQueueWaitSecs = lib.mkOption {
              type = lib.types.ints.positive;
              default = 180;
              description = "Maximum seconds a turn may wait in the Tier 1 FIFO slot queue before fast-escalating to the expert tier (GL1).";
            };
          };
        };
      };

      hindsightUrl = lib.mkOption {
        type = lib.types.str;
        default = "http://10.11.0.20:8888";
        description = "Hindsight dataplane URL for Tier 1 recall.";
      };

      gitScreen = lib.mkOption {
        default = { };
        description = "Optional guard-in screening toggle for Tier 1 `git` read outputs (GC1 OQ-2; default disabled).";
        type = lib.types.submodule {
          options = {
            enable = lib.mkOption {
              type = lib.types.bool;
              default = false;
              description = "Whether to screen Tier 1 `git` tool outputs through guard-in.";
            };
          };
        };
      };

      ghScreen = lib.mkOption {
        default = { };
        description = "Optional guard-in screening toggle for Tier 1 `gh_read` outputs (GC1 OQ-2; default disabled).";
        type = lib.types.submodule {
          options = {
            enable = lib.mkOption {
              type = lib.types.bool;
              default = false;
              description = "Whether to screen Tier 1 `gh_read` tool outputs through guard-in.";
            };
          };
        };
      };

      githubReadTokenFile = lib.mkOption {
        type = lib.types.nullOr secretPath;
        default = null;
        description = "Optional fine-grained zero-permission GitHub read token file for `gh_read` (GC1 OQ-4; must not be in /nix/store).";
      };

      s3 = lib.mkOption {
        default = null;
        description = "Optional S3 transcript archiver configuration (null disables S3 archiving in local mode).";
        type = lib.types.nullOr (
          lib.types.submodule {
            options = {
              endpoint = lib.mkOption {
                type = lib.types.str;
                description = "S3 endpoint URL.";
              };
              region = lib.mkOption {
                type = lib.types.str;
                default = "garage";
                description = "S3 region.";
              };
              bucket = lib.mkOption {
                type = lib.types.str;
                default = "genie-transcripts";
                description = "S3 bucket name.";
              };
              accessKeyId = lib.mkOption {
                type = lib.types.str;
                description = "S3 access key ID.";
              };
              secretKeyFile = lib.mkOption {
                type = secretPath;
                default =
                  if cfg.credentialsDir != null then
                    "${cfg.credentialsDir}/s3-secret-key"
                  else
                    throw "services.genie-agent.s3.secretKeyFile (or services.genie-agent.credentialsDir) must be set";
                defaultText = lib.literalExpression ''"\${cfg.credentialsDir}/s3-secret-key" when cfg.credentialsDir != null'';
                description = "Path to the S3 secret access key file (must not be in /nix/store). Defaults to `\${cfg.credentialsDir}/s3-secret-key` when `credentialsDir` is set.";
              };
            };
          }
        );
      };

      broker = lib.mkOption {
        default = { };
        description = "Proposal broker (A1-A3) and guard-out settings.";
        type = lib.types.submodule {
          options = {
            bridge = lib.mkOption {
              default = null;
              description = "Optional attested xmsg gist broker bridge. Granting a gateway principal send to the broker service grants it the broker’s gist operations.";
              type = lib.types.nullOr (
                lib.types.submodule {
                  options = {
                    allowlist = lib.mkOption {
                      default = [ ];
                      type = lib.types.listOf (
                        lib.types.submodule {
                          options = {
                            service = lib.mkOption {
                              type = lib.types.str;
                              description = "Exact attested gateway service name.";
                            };
                            node = lib.mkOption {
                              type = lib.types.str;
                              description = "Exact attesting gateway node.";
                            };
                          };
                        }
                      );
                      description = "Allowed gateway service/node principals; empty denies every caller.";
                    };
                    maxBodyBytes = lib.mkOption {
                      type = lib.types.ints.between 512 65536;
                      default = 65536;
                      description = "Complete serialized reply budget in bytes, further bounded by the registered bus limit.";
                    };
                  };
                }
              );
            };

            tokenFile = lib.mkOption {
              type = lib.types.nullOr secretPath;
              default = null;
              description = "Optional GitHub PAT file for credentialed proposal writes. Null keeps writes disabled and permits anonymous gist_read proposals; reads still use the configured inbound guard and proposal quota.";
            };

            botLogin = lib.mkOption {
              type = lib.types.str;
              default = "genie-bot";
              description = "GitHub service account login enforced via GET /user for credentialed proposals, gist-update ownership and PR fork ownership.";
            };

            forbiddenLogins = lib.mkOption {
              type = lib.types.listOf lib.types.str;
              default = [ ];
              description = "GitHub logins explicitly forbidden from being used as broker.botLogin or authenticated /user (GC1 Q3).";
            };

            maxProposalsPerThreadPerDay = lib.mkOption {
              type = lib.types.nullOr lib.types.ints.positive;
              default = null;
              description = "Optional per-thread daily cap on acted proposals (GC1 OQ-3).";
            };

            githubApi = lib.mkOption {
              type = lib.types.nullOr lib.types.str;
              default = null;
              description = "Optional GitHub API base URL override.";
            };

            threadLink = lib.mkOption {
              type = lib.types.nullOr lib.types.str;
              default = null;
              description = "Optional public thread URL template containing `{thread}`.";
            };

            guardOut = lib.mkOption {
              default = { };
              description = "Outbound guard-out model settings.";
              type = lib.types.submodule {
                options = {
                  enable = lib.mkOption {
                    type = lib.types.bool;
                    default = true;
                    description = "Whether to run the outbound guard-out model check (the deterministic redactor always runs).";
                  };

                  base = lib.mkOption {
                    type = lib.types.str;
                    default = cfg.model.baseUrl;
                    defaultText = lib.literalExpression "cfg.model.baseUrl";
                    description = "OpenAI-compatible base URL for guard-out.";
                  };

                  model = lib.mkOption {
                    type = lib.types.str;
                    default = cfg.model.id;
                    defaultText = lib.literalExpression "cfg.model.id";
                    description = "Model ID for guard-out.";
                  };

                  keyFile = lib.mkOption {
                    type = lib.types.nullOr secretPath;
                    default = cfg.model.keyFile;
                    defaultText = lib.literalExpression "cfg.model.keyFile";
                    description = "Optional API key file for guard-out (must not be in /nix/store).";
                  };
                };
              };
            };
          };
        };
      };

      eval = lib.mkOption {
        default = { };
        description = "Nix evaluation sandbox settings (E1/E2.3/E4).";
        type = lib.types.submodule {
          options = {
            timeoutMs = lib.mkOption {
              type = lib.types.nullOr lib.types.ints.positive;
              default = null;
              description = "Optional per-eval timeout in milliseconds.";
            };

            backend = lib.mkOption {
              type = lib.types.enum [
                "local"
                "kubernetes"
              ];
              default = "local";
              description = "Explicit evaluation executor; configured backend failures do not fall back.";
            };

            kubernetes = lib.mkOption {
              type = lib.types.nullOr (lib.types.attrsOf lib.types.anything);
              default = null;
              description = "Kubernetes executor API, image, namespace and PVC mapping inputs. See docs/executors.md. Credentials are root-only tokenFile paths.";
            };

            builders = lib.mkOption {
              type = lib.types.nullOr lib.types.str;
              default = null;
              description = "Optional Nix builders specification for trusted IFD evaluations.";
            };

            memoryMax = lib.mkOption {
              type = lib.types.nullOr lib.types.ints.positive;
              default = 4294967296;
              description = "Requested per-eval memory bytes (default 4 GiB); local cgroup or Kubernetes resource limit when available.";
            };
          };
        };
      };

      xmsgSocket = lib.mkOption {
        type = lib.types.nullOr (lib.types.either lib.types.path lib.types.str);
        default = defaultXmsgSocket;
        example = "/run/user/1000/xmsg-sockets";
        description = ''
          Directory holding xmsg's `http.sock`, `agent.sock` and `register.sock`. Every unit that
          talks to xmsg bind-mounts it and gets `XMSG_{HTTP,AGENT,REGISTER}_SOCK` under it. Pin the
          xmsg daemon's sockets to this same directory.

          When `xmsgSocketTrigger` is set (the default under `/run/user/<uid>/`), a preparation unit,
          `genie-xmsg-socket-dir.service`, runs as `user` and creates the directory at 0700 if it is
          absent. Nothing runs as root against the directory.
        '';
      };

      xmsgSocketTrigger = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default =
          let
            m =
              if cfg.xmsgSocket != null then
                builtins.match "/run/user/([0-9]+)/.+" (toString cfg.xmsgSocket)
              else
                null;
          in
          if m == null then null else "user-runtime-dir@${builtins.head m}.service";
        defaultText = lib.literalMD "`user-runtime-dir@<uid>.service` when `xmsgSocket` is under `/run/user/<uid>/`, else `null`";
        example = "user-runtime-dir@1000.service";
        description = ''
          The unit whose lifetime is the lifetime of `xmsgSocket`'s parent. The preparation unit and
          every unit that binds `xmsgSocket` are `WantedBy=`, `Requisite=`, `After=` and `PartOf=` this
          unit, and nothing else wants them: no `multi-user.target`. They start each time the owner's
          runtime directory is set up (first login, or boot with linger) and stop with it. A manual
          start while it is inactive fails at once with a dependency error, without creating the
          directory or entering a restart loop.

          `null` keeps plain `multi-user.target` units with no preparation unit and no readiness
          wait, for a socket directory that exists from boot.
        '';
      };

      xmsgReadinessTimeoutSec = lib.mkOption {
        type = lib.types.ints.positive;
        default = 30;
        description = ''
          With `xmsgSocketTrigger` set, each unit that binds `xmsgSocket` first waits, unprivileged
          and inside its sandbox, for `agent.sock` to accept a connection. After this many seconds
          it fails with exit status 75 (EX_TEMPFAIL). `Restart=on-failure` retries within a bounded
          start limit (5 starts per `10 * (timeout + 5)` seconds); past it the unit stays failed.
        '';
      };

      serviceName = lib.mkOption {
        type = lib.types.str;
        default = "genie";
        description = "xmsg service name registered by genie-agent Tier 1.";
      };

      guardRef = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = "genie-guard";
        example = "genie-guard@sini.bitstream";
        description = "xmsg address of the guard-in service (null when guard.enable is false). Prefix with svc: for strict delivery to a direct service.";
      };

      guardMaxConcurrency = lib.mkOption {
        type = lib.types.ints.positive;
        default = 1;
        description = "Maximum concurrent guard-in requests sent by XmsgGuardClient.";
      };

      guardTimeoutMs = lib.mkOption {
        type = lib.types.ints.positive;
        default = 120000;
        description = "Timeout in milliseconds for each guard-in request.";
      };

      guard = lib.mkOption {
        default = { };
        description = "Inbound guard-in screening and local genie-guard service configuration.";
        type = lib.types.submodule {
          options = {
            enable = lib.mkOption {
              type = lib.types.bool;
              default = true;
              description = "Whether to screen inbound messages, web results, recalled entries, and escalation packages through guard-in (and enable the local genie-guard service in NixOS module mode).";
            };

            package = lib.mkOption {
              type = lib.types.package;
              default = sysPackages.genie-guard;
              defaultText = lib.literalExpression "genie-agent.packages.\${system}.genie-guard";
              description = "The genie-guard package.";
            };

            ninferUrl = lib.mkOption {
              type = lib.types.str;
              default = cfg.model.baseUrl;
              defaultText = lib.literalExpression "cfg.model.baseUrl";
              description = "OpenAI-compatible base URL for genie-guard.";
            };

            model = lib.mkOption {
              type = lib.types.nullOr lib.types.str;
              default = null;
              description = "Optional model ID override for genie-guard.";
            };

            scopeProducer = lib.mkOption {
              type = lib.types.nullOr lib.types.str;
              default = null;
              description = "Exact xmsg service@node allowed to request untrusted_lines review (requires an XS2-capable daemon). Unset disables scoped review.";
            };

            timeoutMs = lib.mkOption {
              type = lib.types.ints.positive;
              default = 120000;
              description = "Per-review timeout in milliseconds for genie-guard.";
            };

            apiKeyFile = lib.mkOption {
              type = lib.types.nullOr secretPath;
              default = cfg.model.keyFile;
              defaultText = lib.literalExpression "cfg.model.keyFile";
              description = "Optional API key file for genie-guard (must not be in /nix/store).";
            };
          };
        };
      };

      experts = lib.mkOption {
        default = { };
        description = "Expert routing and optional local-mode herdr + genie-dispatcher units.";
        type = lib.types.submodule {
          options = {
            enable = lib.mkEnableOption "local genie-herdr@<tier> and genie-dispatcher@<tier> services";

            dispatcherPackage = lib.mkOption {
              type = lib.types.package;
              default = sysPackages.genie-dispatcher;
              defaultText = lib.literalExpression "genie-agent.packages.\${system}.genie-dispatcher";
              description = "The genie-dispatcher package.";
            };

            herdrPackage = lib.mkOption {
              type = lib.types.nullOr lib.types.package;
              default = null;
              apply =
                p:
                if p == null then
                  null
                else if p ? src then
                  p.overrideAttrs (old: {
                    patches = (old.patches or [ ]) ++ [ ./patches/herdr-agent-start-command.patch ];
                  })
                else
                  throw "services.genie-agent.experts.herdrPackage must be a source-built herdr so the agent-start command patch can be applied";
              description = "The herdr package used by genie-herdr@<tier> and genie-dispatcher@<tier>.";
            };

            claudePackage = lib.mkOption {
              type = lib.types.nullOr lib.types.package;
              default = null;
              description = "Optional Claude Code package placed on PATH for genie-herdr@<tier>.";
            };

            xmsgPackage = lib.mkOption {
              type = lib.types.nullOr lib.types.package;
              default =
                if pkgs ? xmsg then
                  pkgs.xmsg
                else if cfg.experts.enable then
                  throw "services.genie-agent.experts.xmsgPackage must be set when pkgs.xmsg is absent"
                else
                  null;
              defaultText = lib.literalExpression "pkgs.xmsg or null";
              apply =
                p:
                if p == null && cfg.experts.enable then
                  throw "services.genie-agent.experts.xmsgPackage must be set when services.genie-agent.experts.enable is true"
                else
                  p;
              description = "The xmsg CLI package placed on PATH for genie-herdr@<tier> and registered in .claude.json mcpServers.xmsg.";
            };

            permissionMode = lib.mkOption {
              type = lib.types.enum [
                "bypassPermissions"
                "acceptEdits"
              ];
              default = "bypassPermissions";
              description = "Non-prompting permission mode for headless expert Claude sessions (§5.2).";
            };

            public = lib.mkOption {
              type = mkTierExpertSubmodule {
                inherit lib cfg;
                tier = "public";
                defaultAddress = "genie-expert-public";
                defaultReposDir = "/var/lib/genie/public-repos";
                defaultMemoryDir = "${../support-memory}";
              };
              default = { };
              description = "Public-tier expert routing address and local-mode workspace configuration.";
            };

            trusted = lib.mkOption {
              type = mkTierExpertSubmodule {
                inherit lib cfg;
                tier = "trusted";
                defaultAddress = "genie-expert-trusted";
                defaultReposDir = "/var/lib/genie/trusted-repos";
                defaultMemoryDir = "${../support-memory}";
              };
              default = { };
              description = "Trusted-tier expert routing address and local-mode workspace configuration.";
            };
          };
        };
      };
    };

  mkCommonAssertions =
    { lib, cfg }:
    [
      {
        assertion =
          cfg.experts.enable
          -> (
            cfg.experts.herdrPackage != null
            && cfg.experts.xmsgPackage != null
            && cfg.experts.public.tokenEnvironmentFile != null
            && cfg.experts.trusted.tokenEnvironmentFile != null
          );
        message = "services.genie-agent.experts.enable requires experts.herdrPackage, experts.xmsgPackage, experts.public.tokenEnvironmentFile and experts.trusted.tokenEnvironmentFile to be set.";
      }
      {
        assertion = (cfg.broker.threadLink != null) -> lib.hasInfix "{thread}" cfg.broker.threadLink;
        message = "services.genie-agent.broker.threadLink must contain the `{thread}` placeholder.";
      }
      {
        assertion = cfg.guard.enable -> (cfg.guardRef != null && cfg.guardRef != "");
        message = "services.genie-agent: guardRef must be set when guard.enable is true.";
      }
    ];

  # Renders the exact Config object expected by src/root/index.ts.
  mkRootConfigAttrs =
    { lib, pkgs }:
    cfg:
    {
      modelKeyFile ? toString cfg.model.keyFile,
      guardOutKeyFile ?
        if cfg.broker.guardOut.enable && cfg.broker.guardOut.keyFile != null then
          toString cfg.broker.guardOut.keyFile
        else
          null,
      brokerTokenFile ? if cfg.broker.tokenFile != null then toString cfg.broker.tokenFile else null,
      githubReadTokenFile ?
        if cfg.githubReadTokenFile != null then toString cfg.githubReadTokenFile else null,
      s3SecretKeyFile ? if cfg.s3 != null then toString cfg.s3.secretKeyFile else null,
    }:
    let
      mirrorAttrs = {
        mirrorRoot = toString cfg.mirror.mirrorRoot;
        worktreeRoot = toString cfg.mirror.worktreeRoot;
      }
      // lib.optionalAttrs (cfg.mirror.maxRepoBytes != null) {
        maxRepoBytes = cfg.mirror.maxRepoBytes;
      }
      // lib.optionalAttrs (cfg.mirror.quotaBytes != null) {
        quotaBytes = cfg.mirror.quotaBytes;
      }
      // lib.optionalAttrs (cfg.mirror.fetchTimeoutMs != null) {
        fetchTimeoutMs = cfg.mirror.fetchTimeoutMs;
      };

      tier1Attrs = {
        searxngUrl = cfg.tier1.searxngUrl;
        cluster = cfg.tier1.cluster;
        memoryRoot = cfg.tier1.memoryRoot;
        maxConcurrentTurns = cfg.tier1.maxConcurrentTurns;
        maxQueueWaitSecs = cfg.tier1.maxQueueWaitSecs;
      }
      // lib.optionalAttrs (cfg.tier1.executor != null) {
        executor = cfg.tier1.executor;
      }
      // lib.optionalAttrs (cfg.tier1.questionTimeoutMs != null) {
        questionTimeoutMs = cfg.tier1.questionTimeoutMs;
      }
      // lib.optionalAttrs (cfg.tier1.checkinMs != null) {
        checkinMs = cfg.tier1.checkinMs;
      };

      guardOutAttrs = {
        enable = cfg.broker.guardOut.enable;
        base = cfg.broker.guardOut.base;
        model = cfg.broker.guardOut.model;
      }
      // lib.optionalAttrs (guardOutKeyFile != null) {
        keyFile = guardOutKeyFile;
      };

      brokerAttrs = {
        tokenFile = brokerTokenFile;
        botLogin = cfg.broker.botLogin;
        guardOut = guardOutAttrs;
      }
      // lib.optionalAttrs (cfg.broker.bridge != null) {
        bridge = cfg.broker.bridge;
      }
      // lib.optionalAttrs (cfg.broker.forbiddenLogins != [ ]) {
        forbiddenLogins = cfg.broker.forbiddenLogins;
      }
      // lib.optionalAttrs (cfg.broker.maxProposalsPerThreadPerDay != null) {
        maxProposalsPerThreadPerDay = cfg.broker.maxProposalsPerThreadPerDay;
      }
      // lib.optionalAttrs (cfg.broker.githubApi != null) {
        githubApi = cfg.broker.githubApi;
      }
      // lib.optionalAttrs (cfg.broker.threadLink != null) {
        threadLink = cfg.broker.threadLink;
      };

      evalAttrs = {
        backend = cfg.eval.backend;
      }
      // lib.optionalAttrs (cfg.eval.kubernetes != null) {
        kubernetes = cfg.eval.kubernetes;
      }
      // lib.optionalAttrs (cfg.eval.timeoutMs != null) {
        timeoutMs = cfg.eval.timeoutMs;
      }
      // lib.optionalAttrs (cfg.eval.builders != null) {
        builders = cfg.eval.builders;
      }
      // lib.optionalAttrs (cfg.eval.memoryMax != null) {
        memoryMax = cfg.eval.memoryMax;
      };
    in
    {
      stateRoot = toString cfg.stateRoot;
      storeRoot = toString cfg.storeRoot;
      mirror = mirrorAttrs;
      pi = lib.getExe cfg.piPackage;
      model = {
        baseUrl = cfg.model.baseUrl;
        api = cfg.model.api;
        id = cfg.model.id;
        keyFile = modelKeyFile;
      };
      tier1 = tier1Attrs;
      guard = {
        enable = cfg.guard.enable;
      };
      gitScreen = {
        enable = cfg.gitScreen.enable;
      };
      ghScreen = {
        enable = cfg.ghScreen.enable;
      };
      githubReadTokenFile = githubReadTokenFile;
      hindsightUrl = cfg.hindsightUrl;
      s3 =
        if cfg.s3 == null then
          null
        else
          {
            endpoint = cfg.s3.endpoint;
            region = cfg.s3.region;
            bucket = cfg.s3.bucket;
            accessKeyId = cfg.s3.accessKeyId;
            secretKeyFile = s3SecretKeyFile;
          };
      broker = brokerAttrs;
      eval = evalAttrs;
      experts = {
        public = cfg.experts.public.address;
        trusted = cfg.experts.trusted.address;
      };
      xmsg = {
        service = cfg.serviceName;
      }
      // lib.optionalAttrs (cfg.guard.enable && cfg.guardRef != null) {
        guard = {
          target = cfg.guardRef;
          maxConcurrency = cfg.guardMaxConcurrency;
          timeoutMs = cfg.guardTimeoutMs;
        };
      };
    };

  mkRootConfigJson =
    { lib, pkgs }:
    cfg: credPaths:
    let
      attrs = mkRootConfigAttrs { inherit lib pkgs; } cfg credPaths;
    in
    ((pkgs.formats.json { }).generate "genie-root-config.json" attrs).overrideAttrs (old: {
      passthru = (old.passthru or { }) // {
        inherit attrs;
      };
    });
}
