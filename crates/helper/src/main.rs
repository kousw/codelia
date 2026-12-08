mod file_mutation;
mod image_model_view;
mod mcp_env;
mod pty;

use std::env;
use std::ffi::OsStr;
use std::io::{self, Write};
use std::process::ExitCode;

fn main() -> ExitCode {
    let mut args = env::args_os().skip(1);
    let command = args.next();
    let mut args = args.peekable();
    if args.peek().is_some_and(|arg| arg == "--") {
        args.next();
    }

    let code = match command.as_deref().and_then(OsStr::to_str) {
        Some("--version") => {
            println!("codelia-helper {}", env!("CARGO_PKG_VERSION"));
            0
        }
        Some("file-mutation") => match file_mutation::run(args, io::stdin().lock()) {
            Ok(()) => 0,
            Err(error) => {
                eprint!("{error}");
                1
            }
        },
        Some("mcp-env") => mcp_env::run(args),
        Some("pty") => pty::run(args),
        Some("image-model-view") => match image_model_view::convert(io::stdin().lock()) {
            Ok(None) => 2,
            Ok(Some(jpeg)) => {
                let mut output = io::stdout().lock();
                match output.write_all(&jpeg).and_then(|()| output.flush()) {
                    Ok(()) => 0,
                    Err(error) => {
                        eprintln!("{error}");
                        1
                    }
                }
            }
            Err(error) => {
                eprintln!("{error}");
                1
            }
        },
        _ => {
            eprintln!(
                "Usage: codelia-helper <file-mutation|mcp-env|pty|image-model-view|--version>"
            );
            1
        }
    };
    ExitCode::from(code)
}
