use std::path::PathBuf;

use clap::{Parser, Subcommand};
use uacie::{
    config::Config,
    ingestion::{ImportFormat, import_path},
    storage::Store,
};

#[derive(Debug, Parser)]
#[command(
    name = "uacie",
    version,
    about = "Local-first AI context and execution engine"
)]
struct Cli {
    #[arg(long, global = true, value_name = "DIR")]
    data_dir: Option<PathBuf>,
    #[command(subcommand)]
    command: Command,
}

#[derive(Debug, Subcommand)]
enum Command {
    Doctor,
    Import {
        path: PathBuf,
        #[arg(long, value_enum)]
        format: Option<ImportFormat>,
        #[arg(long)]
        project: Option<String>,
        #[arg(long, default_value_t = 64 * 1024 * 1024)]
        max_bytes: u64,
    },
    Serve {
        #[arg(long, default_value = "127.0.0.1:4783")]
        bind: String,
    },
}

#[tokio::main]
async fn main() {
    if let Err(error) = run().await {
        eprintln!("error: {error}");
        std::process::exit(1);
    }
}

async fn run() -> uacie::Result<()> {
    let cli = Cli::parse();
    let config = Config::load(cli.data_dir)?;

    match cli.command {
        Command::Doctor => {
            println!("UACIE {}", env!("CARGO_PKG_VERSION"));
            println!("data directory: {}", config.data_dir.display());
            println!("database: SQLite with FTS5");
            println!("provider credentials: environment only; values are not displayed");
            println!("network providers: not contacted");
        }
        Command::Import {
            path,
            format,
            project,
            max_bytes,
        } => {
            let input = import_path(&path, format, max_bytes)?;
            let mut store = Store::open(&config.data_dir)?;
            let report = store.import_batch(input, project.as_deref())?;
            println!(
                "imported={} duplicate={} conversations={} messages={} source={}",
                report.imported,
                report.duplicate,
                report.conversations,
                report.messages,
                report.source_id
            );
        }
        Command::Serve { bind } => {
            let store = Store::open(&config.data_dir)?;
            uacie::interface::server::serve(store, &bind).await?;
        }
    }

    Ok(())
}
