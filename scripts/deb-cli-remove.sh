# Keep local files and links belonging to anyone else, including during upgrades.
if [ "$1" = remove ] || [ "$1" = purge ]; then
    cli_link=/usr/local/bin/shixu-todo-cli
    cli_target='/opt/${sanitizedProductName}/resources/cli/shixu-todo-cli'
    if [ -L "$cli_link" ] && [ "$(readlink "$cli_link")" = "$cli_target" ]; then
        rm "$cli_link" || exit 1
    fi
fi
